import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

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

const readProcessFile = async (filename: string) => {
  let contents = "";
  try {
    contents = await readFile(filename, "utf-8");
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ESRCH")
      )
    ) {
      throw error;
    }
  }
  return contents;
};

const descendants = async (pid: number): Promise<number[]> => {
  const children = String.prototype.trim
    .call(await readProcessFile(`/proc/${pid}/task/${pid}/children`))
    .split(/\s+/u)
    .filter(Boolean)
    .map(Number);
  return [children, ...(await Promise.all(children.map(descendants)))].flat();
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
    const probe = spawnSync(
      "/usr/bin/bwrap",
      [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--",
        "/usr/bin/true"
      ],
      { encoding: "utf-8", timeout: 5000 }
    );
    if (probe.status === 0) {
      const fixture = await mkdtemp("/tmp/concurrent-cancellation-");
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await rm(fixture, { recursive: true, force: true });
      });
      const project = path.join(fixture, "project");
      const source = path.join(fixture, "source");
      const toolchain = path.join(fixture, "toolchain");
      const bin = path.join(toolchain, "bin");
      const marker = `${path.basename(fixture)}.txt`;
      const inputs = new Map([
        ["Cancel.lean", "def cancelled := 1\n"],
        ["Survive.lean", "def survived := 2\n"],
        [marker, "Concurrent cancellation fixture.\n"]
      ]);
      const repo = fileURLToPath(new URL("..", import.meta.url));
      await finishAll([
        ...[
          "LICENSE",
          "README.md",
          "assets/verification.html",
          "package.json",
          "pnpm-workspace.yaml",
          "src/server.ts",
          "src/tsconfig.build.json",
          "src/verifier.ts",
          "tsconfig.json"
        ].map(async (file) => {
          await mkdir(path.dirname(path.join(source, file)), {
            recursive: true
          });
          await copyFile(path.join(repo, file), path.join(source, file));
        }),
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
        })(),
        writeFile(path.join(fixture, "package.json"), "{}\n")
      ]);
      await symlink(
        path.join(repo, "node_modules"),
        path.join(source, "node_modules")
      );
      const artifact = path.join(fixture, "lean-plugin.tgz");
      execFileSync("pnpm", ["pack", "--out", artifact], {
        cwd: source,
        stdio: "pipe",
        timeout: 30_000
      });
      execFileSync(
        "npm",
        ["install", "--ignore-scripts", "--no-audit", "--no-fund", artifact],
        { cwd: fixture, stdio: "pipe", timeout: 30_000 }
      );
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
      const exited = Promise.withResolvers<true>();
      const closed = Promise.withResolvers<true>();
      const onExit = () => {
        exited.resolve(true);
      };
      const onClose = () => {
        closed.resolve(true);
      };
      const errors: Error[] = [];
      const onError = (error: Error) => {
        errors.push(error);
      };
      child.once("exit", onExit);
      child.once("close", onClose);
      child.on("error", onError);
      cleanup.defer(async () => {
        const timer = new AbortController();
        try {
          child.stdin.end();
          if (
            child.pid !== undefined &&
            !(await Promise.race([
              exited.promise,
              delay(5000, false, { signal: timer.signal })
            ]))
          ) {
            child.kill("SIGKILL");
            assert.ok(
              await Promise.race([
                exited.promise,
                delay(3000, false, { signal: timer.signal })
              ]),
              "The installed server child did not exit after SIGKILL."
            );
            assert.fail(
              "The installed server child exceeded its shutdown grace period."
            );
          }
          assert.ok(
            await Promise.race([
              closed.promise,
              delay(3000, false, { signal: timer.signal })
            ]),
            "The installed server stdio did not close."
          );
          assert.deepEqual(errors, []);
        } finally {
          timer.abort();
          child.stdin.destroy();
          child.stdout.destroy();
          child.off("exit", onExit);
          child.off("close", onClose);
          child.off("error", onError);
          child.stdin.removeAllListeners();
          child.stdout.removeAllListeners();
        }
      });
      const client = new Client({
        name: "lean-concurrent-cancellation-test",
        version: "1.0.0"
      });
      cleanup.defer(async () => {
        await client.close();
      });
      await once(child, "spawn");
      await client.connect(
        new StdioServerTransport(child.stdout, child.stdin),
        {
          timeout: 5000
        }
      );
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
            Array.from(await descendants(serverPid), async (pid) => ({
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
