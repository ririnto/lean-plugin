import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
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

const bubblewrapSkip = (): string | false => {
  let result: string | false =
    "Lean cancellation requires Linux and Bubblewrap.";
  if (process.platform === "linux") {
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
    result =
      probe.status === 0
        ? false
        : `Bubblewrap cannot start: ${probe.error?.message ?? probe.stderr.trim()}`;
  }
  return result;
};

const waitFor = async <T>(
  probe: () => T | null | Promise<T | null>,
  description: string,
  until = performance.now() + 5000
): Promise<T> => {
  const result = await probe();
  if (result === null && performance.now() >= until) {
    throw new Error(`Timed out waiting for ${description}.`);
  }
  if (result === null) {
    await delay(10);
  }
  return result ?? (await waitFor(probe, description, until));
};

const stagingRoots = async (parent: string) =>
  await readdir(parent, { withFileTypes: true }).then((entries) =>
    entries
      .filter(
        (entry) => entry.isDirectory() && entry.name.startsWith("lean-plugin-")
      )
      .map((entry) => path.join(parent, entry.name))
  );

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

const ownedDescendants = async (pid: number): Promise<number[]> => {
  const children = await readProcessFile(
    `/proc/${pid}/task/${pid}/children`
  ).then((contents) =>
    contents.trim().split(/\s+/u).filter(Boolean).map(Number)
  );
  return [
    ...children,
    ...(await Promise.all(children.map(ownedDescendants)).then((trees) =>
      trees.flat()
    ))
  ];
};

const testTimeout = 35_000;

await test(
  "MCP cancellation stops running and preparing Lean checks and preserves a normal result",
  { skip: bubblewrapSkip(), timeout: testTimeout },
  async (context) => {
    const testDeadline = performance.now() + testTimeout;
    const fixture = await mkdtemp("/tmp/lean-cancellation-");
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const stagingParent = path.join(fixture, "staging");
    const preload = path.join(fixture, "staging.mjs");
    const bulk = "bulk";
    const repo = fileURLToPath(new URL("..", import.meta.url));
    const cleanup = new AsyncDisposableStack();
    context.after(async () => {
      await cleanup.disposeAsync();
    });
    cleanup.defer(async () => {
      await rm(fixture, { recursive: true, force: true });
    });
    await Promise.all([
      mkdir(project),
      mkdir(stagingParent),
      mkdir(bin, { recursive: true }),
      symlink(
        path.join(repo, "node_modules"),
        path.join(fixture, "node_modules")
      ),
      writeFile(
        path.join(fixture, "package.json"),
        '{"type":"module","version":"1.0.0"}\n'
      )
    ]);
    await Promise.all([
      writeFile(
        preload,
        `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
const { mkdtemp } = fs;
fs.mkdtemp = async (prefix, options) =>
  await mkdtemp(
    prefix === "/tmp/lean-plugin-"
      ? fileURLToPath(new URL("./staging/lean-plugin-", import.meta.url))
      : prefix,
    options
  );
syncBuiltinESMExports();
`
      ),
      writeFile(path.join(project, "Cancel.lean"), "def cancelled := 1\n"),
      writeFile(path.join(project, "Control.lean"), "def control := 2\n"),
      writeFile(
        path.join(bin, "lean"),
        "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
        { mode: 0o700 }
      ),
      writeFile(
        path.join(bin, "lake"),
        `#!/bin/sh
set -eu
case "$1:$2" in
  lean:/project/Cancel.lean)
    sh -c 'sleep 60 & wait' lean-cancellation-descendant &
    printf 'running\\n' > active.tmp
    mv active.tmp active
    wait
    ;;
  lean:/project/Control.lean)
    cat "$2"
    ;;
  *)
    exit 1
    ;;
esac
`,
        { mode: 0o700 }
      )
    ]);
    execFileSync("pnpm", ["build", "--outDir", path.join(fixture, "dist")], {
      cwd: repo,
      stdio: "pipe",
      timeout: 10_000
    });
    const child = spawn(
      process.execPath,
      ["--import", preload, path.join(fixture, "dist", "server.js")],
      {
        env: {
          ...getDefaultEnvironment(),
          LEAN_PLUGIN_PROJECT: project,
          LEAN_PLUGIN_TOOLCHAIN: toolchain,
          LEAN_PLUGIN_TRACE: "1"
        }
      }
    );
    const exited = Promise.withResolvers<true>();
    const onExit = () => {
      exited.resolve(true);
    };
    const errors: Error[] = [];
    const onError = (error: Error) => {
      errors.push(error);
    };
    const trace: string[] = [];
    const appendTrace = (chunk: Buffer) => {
      trace.push(chunk.toString("utf-8"));
    };
    child.once("exit", onExit);
    child.on("error", onError);
    child.stderr.on("data", appendTrace);
    cleanup.defer(async () => {
      const deadline = new AbortController();
      const waitForExit = async (until: number) =>
        await Promise.race([
          exited.promise,
          delay(Math.max(0, until - performance.now()), false, {
            signal: deadline.signal
          })
        ]);
      try {
        child.stdin.end();
        if (child.pid !== undefined) {
          const graceful = await waitForExit(
            Math.min(testDeadline, performance.now() + 5000)
          );
          if (!graceful) {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
            assert.ok(
              await waitForExit(testDeadline),
              "The owned server child is still alive at the test deadline."
            );
          }
          assert.ok(
            graceful,
            "The owned server exceeded its shutdown grace period."
          );
        }
        assert.deepEqual(errors, []);
      } finally {
        deadline.abort();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.off("exit", onExit);
        child.off("error", onError);
        child.stdin.removeAllListeners();
        child.stdout.removeAllListeners();
        child.stderr.off("data", appendTrace);
      }
    });
    const client = new Client({
      name: "lean-cancellation-test",
      version: "1.0.0"
    });
    cleanup.defer(async () => {
      await client.close();
    });
    await once(child, "spawn");
    await client.connect(new StdioServerTransport(child.stdout, child.stdin), {
      timeout: 5000
    });
    const { pid: serverPid } = child;
    assert.ok(serverPid !== undefined);
    const running = new AbortController();
    const cancelRunning = assert.rejects(
      client.callTool(
        { name: "lean_diagnostics", arguments: { file: "Cancel.lean" } },
        { signal: running.signal, timeout: 15_000 }
      ),
      /cancel running check/u
    );
    try {
      const stage = await waitFor(
        async () =>
          await stagingRoots(stagingParent).then(
            (copies) =>
              copies.find((copy) =>
                existsSync(path.join(copy, "project", "active"))
              ) ?? null
          ),
        "the running stub in its staged copy"
      );
      const processes = await waitFor(async () => {
        const owned = await ownedDescendants(serverPid).then(
          async (descendants) =>
            await Promise.all(
              descendants.map(async (pid) => ({
                pid,
                command: await readProcessFile(`/proc/${pid}/cmdline`)
              }))
            )
        );
        return owned.some(({ command }) =>
          command.includes("/toolchain/bin/lake")
        ) &&
          owned.some(({ command }) =>
            command.includes("lean-cancellation-descendant")
          ) &&
          owned.some(({ command }) => command === "sleep\u000060\u0000")
          ? owned.filter(({ command }) => command !== "")
          : null;
      }, "the owned Lake command and its descendants");
      running.abort(new Error("cancel running check"));
      await cancelRunning;
      await waitFor(
        async () =>
          !existsSync(stage) &&
          (await Promise.all(
            processes.map(
              async ({ pid, command }) =>
                (await readProcessFile(`/proc/${pid}/cmdline`)) !== command
            )
          ).then((ended) => ended.every(Boolean)))
            ? true
            : null,
        "termination of the sandbox processes and deletion of the stage"
      );
      assert.equal(
        await readFile(path.join(project, "Cancel.lean"), "utf-8"),
        "def cancelled := 1\n"
      );
      assert.equal(
        await readFile(path.join(project, "Control.lean"), "utf-8"),
        "def control := 2\n"
      );
      assert.deepEqual(await stagingRoots(stagingParent), []);
    } finally {
      if (!running.signal.aborted) {
        running.abort(new Error("cancel running check"));
      }
      await cancelRunning;
    }
    assert.deepEqual(
      await client
        .callTool(
          { name: "lean_diagnostics", arguments: { file: "Control.lean" } },
          { timeout: 10_000 }
        )
        .then((result) => result.structuredContent),
      { status: "passed", output: "def control := 2" }
    );
    await mkdir(path.join(project, bulk));
    const copyEntries = 1500;
    await Promise.all(
      Array.from({ length: copyEntries }, async (_, index) => {
        await writeFile(path.join(project, bulk, `${index}.txt`), "");
      })
    );
    trace.length = 0;
    const preparing = new AbortController();
    const cancelPreparation = assert.rejects(
      client.callTool(
        { name: "lean_diagnostics", arguments: { file: "Control.lean" } },
        { signal: preparing.signal, timeout: 15_000 }
      ),
      /cancel preparing check/u
    );
    try {
      const stage = await waitFor(async () => {
        const [copy] = await stagingRoots(stagingParent);
        const copiedBulk =
          copy === undefined ? null : path.join(copy, "project", bulk);
        const count =
          copiedBulk !== null && existsSync(copiedBulk)
            ? await readdir(copiedBulk).then((files) => files.length)
            : 0;
        return copy !== undefined && count > 0 && count < copyEntries
          ? copy
          : null;
      }, "a partial workspace copy");
      preparing.abort(new Error("cancel preparing check"));
      await cancelPreparation;
      await waitFor(
        () => (existsSync(stage) ? null : true),
        "deletion of the partial stage"
      );
      await delay(50);
      assert.ok(!existsSync(stage));
      assert.deepEqual(await stagingRoots(stagingParent), []);
      assert.doesNotMatch(trace.join(""), /lake diagnostics started/u);
      assert.equal(
        await readFile(path.join(project, "Cancel.lean"), "utf-8"),
        "def cancelled := 1\n"
      );
      assert.equal(
        await readFile(path.join(project, "Control.lean"), "utf-8"),
        "def control := 2\n"
      );
    } finally {
      if (!preparing.signal.aborted) {
        preparing.abort(new Error("cancel preparing check"));
      }
      await cancelPreparation;
    }
  }
);
