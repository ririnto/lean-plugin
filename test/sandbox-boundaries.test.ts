import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import type { Socket } from "node:net";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

const bubblewrapSkip = (): string | false => {
  let reason: string | false =
    "Lean sandbox checks require Linux and Bubblewrap.";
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
        : `Bubblewrap cannot start: ${probe.error?.message ?? probe.stderr.trim()} (status ${probe.status}, signal ${probe.signal})`;
  }
  return reason;
};

const testTimeout = 90_000;

await test(
  "the installed Lean command enforces network, environment, and toolchain boundaries",
  { skip: bubblewrapSkip(), timeout: testTimeout },
  async (context) => {
    const testDeadline = performance.now() + testTimeout;
    const fixture = await mkdtemp("/tmp/lean-sandbox-boundaries-");
    const cleanup = new AsyncDisposableStack();
    context.after(async () => {
      await cleanup.disposeAsync();
    });
    cleanup.defer(async () => {
      await rm(fixture, { recursive: true, force: true });
    });
    const sockets = new Set<Socket>();
    const listenerErrors: Error[] = [];
    const onListenerError = (error: Error) => {
      listenerErrors.push(error);
    };
    const listener = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", onListenerError);
      socket.once("close", () => {
        socket.off("error", onListenerError);
        sockets.delete(socket);
      });
      socket.end("host loopback control\n");
    });
    listener.on("error", onListenerError);
    cleanup.defer(async () => {
      try {
        for (const socket of sockets) {
          socket.destroy();
        }
        if (listener.listening) {
          await listener[Symbol.asyncDispose]();
        }
        assert.deepEqual(listenerErrors, []);
      } finally {
        listener.removeAllListeners();
      }
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    assert.ok(address !== null && typeof address === "object");
    const { port } = address;
    const control = createConnection({ host: "127.0.0.1", port });
    const onControlTimeout = () => {
      control.destroy(new Error("The host loopback control did not respond."));
    };
    try {
      control.setTimeout(5000, onControlTimeout);
      assert.equal(await text(control), "host loopback control\n");
    } finally {
      control.setTimeout(0);
      control.off("timeout", onControlTimeout);
      control.destroy();
    }
    const source = path.join(fixture, "source");
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const repo = fileURLToPath(new URL("..", import.meta.url));
    await Promise.all([
      mkdir(project),
      mkdir(bin, { recursive: true }),
      writeFile(path.join(fixture, "package.json"), "{}\n"),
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
        const destination = path.join(source, file);
        await mkdir(path.dirname(destination), { recursive: true });
        await copyFile(path.join(repo, file), destination);
      })
    ]);
    await Promise.all([
      symlink(
        path.join(repo, "node_modules"),
        path.join(source, "node_modules")
      ),
      writeFile(path.join(project, "Input.lean"), "def sandboxControl := 1\n"),
      writeFile(
        path.join(bin, "lean"),
        "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
        { mode: 0o700 }
      ),
      writeFile(
        path.join(bin, "lake"),
        `#!/bin/sh
set -eu
test "$1" = lean
test "$2" = /project/Input.lean
if detail=$(timeout 3 bash -c 'printf "probe\\n" > /dev/tcp/127.0.0.1/${port}' 2>&1); then
  printf 'network: reachable\\n'
else
  printf 'network: blocked\\n%s\\n' "$detail"
fi
if [ "\${LEAN_SANDBOX_BOUNDARY_DUMMY+x}" = x ]; then
  printf 'environment: inherited\\n'
else
  printf 'environment: dummy variable is absent\\n'
fi
if detail=$( ( printf 'marker\\n' > /toolchain/boundary-marker ) 2>&1); then
  printf 'toolchain: writable\\n'
else
  printf 'toolchain: blocked\\n%s\\n' "$detail"
fi
printf 'project read: %s\\n' "$(cat "$2")"
printf 'staged write succeeded\\n' > /project/staged-marker
printf 'project write: %s\\n' "$(cat /project/staged-marker)"
`,
        { mode: 0o700 }
      )
    ]);
    const artifact = path.join(fixture, "lean-plugin.tgz");
    execFileSync("pnpm", ["pack", "--out", artifact], {
      cwd: source,
      stdio: "pipe",
      timeout: 25_000
    });
    execFileSync(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", artifact],
      { cwd: fixture, stdio: "pipe", timeout: 25_000 }
    );
    const child = spawn(
      path.join(fixture, "node_modules", ".bin", "lean-plugin"),
      {
        cwd: fixture,
        env: {
          ...getDefaultEnvironment(),
          LEAN_PLUGIN_PROJECT: project,
          LEAN_PLUGIN_TOOLCHAIN: toolchain,
          LEAN_SANDBOX_BOUNDARY_DUMMY: "synthetic-sandbox-test-value"
        }
      }
    );
    const exited = Promise.withResolvers<true>();
    const onExit = () => {
      exited.resolve(true);
    };
    const childErrors: Error[] = [];
    const onChildError = (error: Error) => {
      childErrors.push(error);
    };
    child.once("exit", onExit);
    child.on("error", onChildError);
    child.stderr.resume();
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
              "The installed server child did not exit."
            );
          }
          assert.ok(
            graceful,
            "The installed server exceeded its shutdown grace period."
          );
        }
        assert.deepEqual(childErrors, []);
      } finally {
        deadline.abort();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.off("exit", onExit);
        child.off("error", onChildError);
        child.stdin.removeAllListeners();
        child.stdout.removeAllListeners();
      }
    });
    const client = new Client({
      name: "lean-sandbox-boundary-test",
      version: "1.0.0"
    });
    cleanup.defer(async () => {
      await client.close();
    });
    await once(child, "spawn");
    await client.connect(new StdioServerTransport(child.stdout, child.stdin), {
      timeout: 5000
    });
    const { isError, structuredContent } = await client.callTool(
      { name: "lean_diagnostics", arguments: { file: "Input.lean" } },
      { timeout: 15_000 }
    );
    assert.equal(isError, false);
    const { output } = z
      .object({ status: z.literal("passed"), output: z.string() })
      .parse(structuredContent);
    assert.match(output, /^network: blocked$/mu);
    assert.match(output, /Connection refused|Network is unreachable/u);
    assert.match(output, /^environment: dummy variable is absent$/mu);
    assert.match(output, /^toolchain: blocked$/mu);
    assert.match(output, /Read-only file system/u);
    assert.match(output, /^project read: def sandboxControl := 1$/mu);
    assert.match(output, /^project write: staged write succeeded$/mu);
    assert.equal(
      await readFile(path.join(project, "Input.lean"), "utf-8"),
      "def sandboxControl := 1\n"
    );
    assert.ok(!existsSync(path.join(project, "staged-marker")));
    assert.ok(!existsSync(path.join(toolchain, "boundary-marker")));
  }
);
