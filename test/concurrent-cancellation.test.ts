import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

import { installPackage } from "./support/install.ts";
import { connectSpawnedClient } from "./support/mcp.ts";
import { ownedDescendants, readProcessFile } from "./support/process.ts";
import { probeSandbox } from "./support/sandbox.ts";

const waitFor = async <T>(
  probe: () => Promise<T | null>,
  description: string,
  deadline = performance.now() + 8000
): Promise<T> => {
  const value = await probe();
  if (value === null) {
    assert.ok(
      performance.now() < deadline,
      `Timed out waiting for ${description}.`
    );
    await delay(20);
  }
  return value ?? (await waitFor(probe, description, deadline));
};

const ownedStages = async (marker: string) =>
  Iterator.from(await readdir("/tmp"))
    .filter((name) => name.startsWith("lean-plugin-"))
    .map((name) => path.join("/tmp", name))
    .filter((root) => existsSync(path.join(root, "project", marker)))
    .toArray();

const finishAll = async (jobs: Promise<unknown>[]) => {
  for (const outcome of await Promise.allSettled(jobs)) {
    if (outcome.status === "rejected") {
      throw outcome.reason;
    }
  }
};

await test(
  "cancelling one installed MCP diagnostics request leaves the other running",
  {
    skip:
      process.platform !== "linux" &&
      "Concurrent Lean cancellation requires Linux and Bubblewrap.",
    timeout: 120_000
  },
  async (context) => {
    const probe = probeSandbox();
    if (probe.status === 0) {
      const fixture = await mkdtemp("/tmp/concurrent-cancellation-");
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await rm(fixture, { recursive: true, force: true });
      });
      const project = path.join(fixture, "project");
      const toolchain = path.join(fixture, "toolchain");
      const bin = path.join(toolchain, "bin");
      const marker = `${path.basename(fixture)}.txt`;
      const inputs = new Map([
        ["Cancel.lean", "def cancelled := 1\n"],
        ["Survive.lean", "def survived := 2\n"],
        [marker, "Concurrent cancellation fixture.\n"]
      ]);
      await finishAll([
        (async () => {
          await mkdir(project);
          await finishAll(
            Array.from(inputs, async ([file, content]) => {
              await writeFile(path.join(project, file), content);
            })
          );
        })(),
        (async () => {
          await mkdir(bin, { recursive: true });
          await writeFile(
            path.join(bin, "lean"),
            "#!/bin/sh\nprintf 'Lean (version 4.36.0, concurrent cancellation fixture)\\n'\n",
            { mode: 0o700 }
          );
          await writeFile(
            path.join(bin, "lake"),
            `#!/bin/sh
set -eu
[ "$#" -eq 2 ] && [ "$1" = lean ] || exit 1
case "$2" in
  /project/Cancel.lean|/project/Survive.lean) ;;
  *) exit 1 ;;
esac
input=\${2##*/}
touch "$input.ready"
remaining=250
while [ ! -f release ] && [ "$remaining" -gt 0 ]; do
  sleep 0.1
  remaining=$((remaining - 1))
done
[ -f release ] || exit 1
cat "$2"
`,
            { mode: 0o700 }
          );
        })()
      ]);
      await installPackage(fixture, 30_000);
      const stages = new Set<string>();
      cleanup.defer(async () => {
        await finishAll(
          Array.from(
            new Set([...stages, ...(await ownedStages(marker))]),
            async (root) => {
              await rm(root, { recursive: true, force: true });
            }
          )
        );
      });
      const child = spawn(path.join(fixture, "node_modules/.bin/lean-plugin"), {
        cwd: fixture,
        env: {
          ...getDefaultEnvironment(),
          LEAN_PLUGIN_PROJECT: project,
          LEAN_PLUGIN_TOOLCHAIN: toolchain
        },
        stdio: ["pipe", "pipe", "inherit"]
      });
      const { client } = await connectSpawnedClient(cleanup, child, {
        name: "lean-concurrent-cancellation-test",
        waitFor: "exit-and-close",
        killWait: 3000
      });
      const { pid: serverPid } = child;
      assert.ok(serverPid !== undefined);
      const cancel = new AbortController();
      const survivor = new AbortController();
      const finished = new Set<string>();
      const check = async (file: string, signal: AbortSignal) => {
        try {
          return await client.callTool(
            { name: "lean_diagnostics", arguments: { file } },
            { signal, timeout: 30_000 }
          );
        } finally {
          finished.add(file);
        }
      };
      const cancelled = check("Cancel.lean", cancel.signal);
      const surviving = check("Survive.lean", survivor.signal);
      const settled = Promise.allSettled([cancelled, surviving]);
      cleanup.defer(async () => {
        cancel.abort();
        survivor.abort();
        await settled;
      });
      const running = async (file: string) => {
        const root = Iterator.from(await ownedStages(marker)).find((stage) =>
          existsSync(path.join(stage, "project", `${file}.ready`))
        );
        const matching = Iterator.from(
          await Promise.all(
            Array.from(await ownedDescendants(serverPid), async (pid) => ({
              pid,
              command: await readProcessFile(`/proc/${pid}/cmdline`)
            }))
          )
        ).find(
          ({ command }) =>
            command ===
            `/bin/sh\u0000/toolchain/bin/lake\u0000lean\u0000/project/${file}\u0000`
        );
        if (root !== undefined) {
          stages.add(root);
        }
        return root !== undefined && matching !== undefined
          ? { root, ...matching }
          : null;
      };
      const first = await waitFor(
        async () => await running("Cancel.lean"),
        "the cancelled Lake stub"
      );
      const second = await waitFor(
        async () => await running("Survive.lean"),
        "the surviving Lake stub"
      );
      assert.notEqual(first.pid, second.pid);
      assert.notEqual(first.root, second.root);
      assert.equal(
        finished.size,
        0,
        "Both diagnostics must be pending before cancellation."
      );
      cancel.abort(new Error("cancel only the first diagnostics request"));
      await assert.rejects(
        cancelled,
        /cancel only the first diagnostics request/u
      );
      await waitFor(
        async () =>
          !existsSync(first.root) &&
          (await readProcessFile(`/proc/${first.pid}/cmdline`)) !==
            first.command
            ? true
            : null,
        "the cancelled Lake stub to exit and its staging root to disappear"
      );
      assert.ok(
        !finished.has("Survive.lean"),
        "The other diagnostics request must still be pending."
      );
      assert.equal(
        await readProcessFile(`/proc/${second.pid}/cmdline`),
        second.command
      );
      assert.ok(
        existsSync(path.join(second.root, "project", "Survive.lean.ready"))
      );
      await writeFile(path.join(second.root, "project", "release"), "");
      const result = await surviving;
      assert.equal(result.isError, false);
      assert.deepEqual(result.structuredContent, {
        status: "passed",
        output: "def survived := 2"
      });
      assert.ok(
        !existsSync(second.root),
        "The successful request must remove its staging root."
      );
      assert.deepEqual(await ownedStages(marker), []);
      assert.deepEqual(new Set(await readdir(project)), new Set(inputs.keys()));
      await finishAll(
        Array.from(inputs, async ([file, content]) => {
          assert.equal(
            await readFile(path.join(project, file), "utf-8"),
            content
          );
        })
      );
    } else {
      context.skip(
        `Bubblewrap cannot start: ${probe.error?.message ?? probe.stderr.trim()}`
      );
    }
  }
);
