import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const bubblewrapSkip = (): string | false => {
  let reason: string | false = "Lean diagnostics require Linux and Bubblewrap.";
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
    reason =
      probe.status === 0
        ? false
        : `Bubblewrap cannot start: ${probe.error?.message ?? probe.stderr.trim()}`;
  }
  return reason;
};

const cases = [
  {
    name: "unterminated stdout and stderr are separate lines",
    file: "Both.lean",
    command: "printf 'building'; printf 'error: failed proof' >&2; exit 1",
    status: "failed",
    output: "building\nerror: failed proof"
  },
  {
    name: "stdout alone stays unchanged",
    file: "Stdout.lean",
    command: "printf 'build complete'",
    status: "passed",
    output: "build complete"
  },
  {
    name: "stderr alone stays unchanged",
    file: "Stderr.lean",
    command: "printf 'check could not run' >&2; exit 2",
    status: "unavailable",
    output: "check could not run"
  },
  {
    name: "a trailing newline already separates the streams",
    file: "Trailing.lean",
    command: "printf 'building\\n'; printf 'warning: proof replayed' >&2",
    status: "passed",
    output: "building\nwarning: proof replayed"
  },
  {
    name: "a leading newline already separates the streams",
    file: "Leading.lean",
    command: "printf 'building'; printf '\\nwarning: proof replayed' >&2",
    status: "passed",
    output: "building\nwarning: proof replayed"
  }
] as const;

const testTimeout = 45_000;

await test(
  "Lean diagnostics preserve the boundary between stdout and stderr",
  { skip: bubblewrapSkip(), timeout: testTimeout },
  async (context) => {
    const testDeadline = performance.now() + testTimeout;
    const fixture = await mkdtemp(path.join(tmpdir(), "lean-output-streams-"));
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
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
      ...cases.map(async ({ file }) => {
        await writeFile(
          path.join(project, file),
          "example : True := trivial\n"
        );
      }),
      writeFile(
        path.join(bin, "lean"),
        "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
        { mode: 0o700 }
      ),
      writeFile(
        path.join(bin, "lake"),
        `#!/bin/sh
case "$1:$2" in
${cases.map(({ file, command }) => `  lean:/project/${file}) ${command} ;;`).join("\n")}
  *) exit 1 ;;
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
      [path.join(fixture, "dist", "server.js")],
      {
        env: {
          ...getDefaultEnvironment(),
          LEAN_PLUGIN_PROJECT: project,
          LEAN_PLUGIN_TOOLCHAIN: toolchain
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
    const stderr: Buffer[] = [];
    const onStderr = (chunk: Buffer) => {
      stderr.push(chunk);
    };
    child.once("exit", onExit);
    child.on("error", onError);
    child.stderr.on("data", onStderr);
    cleanup.defer(async () => {
      const timer = new AbortController();
      const waitForExit = async (until: number) =>
        await Promise.race([
          exited.promise,
          delay(Math.max(0, until - performance.now()), false, {
            signal: timer.signal
          })
        ]);
      try {
        child.stdin.end();
        if (child.pid !== undefined) {
          const graceful = await waitForExit(
            Math.min(testDeadline, performance.now() + 5000)
          );
          if (
            !graceful &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            child.kill("SIGKILL");
          }
          assert.ok(
            graceful || (await waitForExit(testDeadline)),
            "The owned server child is still alive at the test deadline."
          );
          assert.ok(
            graceful,
            "The owned server exceeded its shutdown grace period."
          );
          assert.equal(
            child.exitCode,
            0,
            Buffer.concat(stderr).toString("utf-8")
          );
        }
        assert.deepEqual(errors, []);
      } finally {
        timer.abort();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.off("exit", onExit);
        child.off("error", onError);
        child.stdin.removeAllListeners();
        child.stdout.removeAllListeners();
        child.stderr.off("data", onStderr);
      }
    });
    const client = new Client({
      name: "lean-output-streams-test",
      version: "1.0.0"
    });
    cleanup.defer(async () => {
      await client.close();
    });
    await once(child, "spawn");
    await client.connect(new StdioServerTransport(child.stdout, child.stdin), {
      timeout: 5000
    });
    await Promise.all(
      cases.map(async ({ name, file, status, output }) => {
        await context.test(name, async () => {
          const result = await client.callTool(
            { name: "lean_diagnostics", arguments: { file } },
            { timeout: 5000 }
          );
          assert.deepEqual(result.structuredContent, { status, output });
          assert.equal(result.isError === true, status !== "passed");
        });
      })
    );
  }
);
