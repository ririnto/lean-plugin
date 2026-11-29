import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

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

const stagesWith = async (entry: string) =>
  await readdir("/tmp", { withFileTypes: true }).then((entries) =>
    entries
      .filter(
        (directory) =>
          directory.isDirectory() && directory.name.startsWith("lean-plugin-")
      )
      .map((directory) => path.join("/tmp", directory.name, "project"))
      .filter((project) => existsSync(path.join(project, entry)))
  );

const readProcessFile = async (filename: string) => {
  let contents = "";
  try {
    contents = await readFile(filename, "utf-8");
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error && error.code === "ENOENT")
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

await test(
  "MCP cancellation stops running and preparing Lean checks and preserves a normal result",
  { skip: bubblewrapSkip(), timeout: 35_000 },
  async (context) => {
    const fixture = await mkdtemp("/tmp/lean-cancellation-");
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const marker = path.basename(fixture);
    const repo = fileURLToPath(new URL("..", import.meta.url));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(fixture, "dist", "server.js")],
      env: {
        LEAN_PLUGIN_PROJECT: project,
        LEAN_PLUGIN_TOOLCHAIN: toolchain,
        LEAN_PLUGIN_TRACE: "1"
      },
      stderr: "pipe"
    });
    const client = new Client({
      name: "lean-cancellation-test",
      version: "1.0.0"
    });
    const trace: string[] = [];
    const appendTrace = (chunk: Buffer) => {
      trace.push(chunk.toString("utf-8"));
    };
    const { stderr } = transport;
    assert.ok(stderr instanceof PassThrough);
    stderr.on("data", appendTrace);
    context.after(async () => {
      try {
        await client.close();
      } finally {
        stderr.off("data", appendTrace);
        stderr.destroy();
        await rm(fixture, { recursive: true, force: true });
      }
    });
    await Promise.all([
      mkdir(project),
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
      writeFile(path.join(project, marker), ""),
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
    await client.connect(transport);
    const serverPid = transport.pid;
    assert.ok(serverPid !== null);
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
          await stagesWith(marker).then(
            (copies) =>
              copies.find((copy) => existsSync(path.join(copy, "active"))) ??
              null
          ),
        "the running stub in its staged copy"
      );
      const processes = await waitFor(async () => {
        const descendants = await ownedDescendants(serverPid);
        const owned = await Promise.all(
          descendants.map(async (pid) => ({
            pid,
            command: await readProcessFile(`/proc/${pid}/cmdline`)
          }))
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
    const bulk = `${marker}-bulk`;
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
        const [copy] = await stagesWith(bulk);
        const count =
          copy === undefined
            ? copyEntries
            : await readdir(path.join(copy, bulk)).then(
                (files) => files.length
              );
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
      assert.deepEqual(await stagesWith(bulk), []);
      assert.doesNotMatch(trace.join(""), /lake diagnostics started/u);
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
