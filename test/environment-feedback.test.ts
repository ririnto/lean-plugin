import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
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

const bubblewrap = "/usr/bin/bwrap";
const sandboxArgs = ["--unshare-all", "--die-with-parent", "--new-session"];
const repo = fileURLToPath(new URL("..", import.meta.url));
const testTimeout = 60_000;

const installCommand = async (fixture: string) => {
  const source = path.join(fixture, "source");
  await Promise.all(
    [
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
      const target = path.join(source, file);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(repo, file), target);
    })
  );
  await Promise.all([
    symlink(path.join(repo, "node_modules"), path.join(source, "node_modules")),
    writeFile(path.join(fixture, "package.json"), "{}\n")
  ]);
  const archive = path.join(fixture, "lean-plugin.tgz");
  execFileSync("pnpm", ["pack", "--out", archive], {
    cwd: source,
    timeout: 15_000
  });
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", archive],
    { cwd: fixture, timeout: 15_000 }
  );
  return path.join(fixture, "node_modules", ".bin", "lean-plugin");
};

const withInstalledClient = async (
  executable: string,
  args: string[],
  fixture: string,
  deadline: number,
  check: (client: Client) => Promise<void>
) => {
  const child = spawn(executable, args, {
    cwd: fixture,
    env: {
      ...getDefaultEnvironment(),
      LEAN_PLUGIN_PROJECT: path.join(fixture, "project"),
      LEAN_PLUGIN_TOOLCHAIN: path.join(fixture, "toolchain")
    }
  });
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
  await using cleanup = new AsyncDisposableStack();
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
          Math.min(deadline, performance.now() + 5000)
        );
        if (!graceful && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        assert.ok(
          graceful || (await waitForExit(deadline)),
          "The installed server is still alive at the test deadline."
        );
        assert.ok(
          graceful,
          "The installed server exceeded its shutdown grace period."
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
    name: "lean-environment-feedback-test",
    version: "1.0.0"
  });
  cleanup.defer(async () => {
    await client.close();
  });
  await once(child, "spawn");
  await client.connect(new StdioServerTransport(child.stdout, child.stdin), {
    timeout: 5000
  });
  await check(client);
};

const diagnostics = async (client: Client, file: string) =>
  await client.callTool(
    { name: "lean_diagnostics", arguments: { file } },
    { timeout: 5000 }
  );

await test(
  "the installed verifier reports Bubblewrap and Lean environment failures",
  {
    skip: process.platform !== "linux" && "The verifier requires Linux.",
    timeout: testTimeout
  },
  async (context) => {
    const deadline = performance.now() + testTimeout;
    const probe = existsSync(bubblewrap)
      ? spawnSync(
          bubblewrap,
          [
            ...sandboxArgs,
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
        )
      : null;
    const startupDiagnostic =
      probe?.status === 1 && probe.stderr.startsWith("bwrap:")
        ? probe.stderr.split("\n", 1).join("").trimEnd()
        : null;
    if (probe !== null && probe.status !== 0 && startupDiagnostic === null) {
      context.skip(
        `Bubblewrap probe produced no startup diagnostic: ${probe.error?.message ?? (probe.stderr.trim() || `status ${probe.status}, signal ${probe.signal}`)}`
      );
    } else {
      const fixture = await mkdtemp("/tmp/lean-environment-feedback-");
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await rm(fixture, { recursive: true, force: true });
      });
      const project = path.join(fixture, "project");
      const bin = path.join(fixture, "toolchain", "bin");
      await Promise.all([mkdir(project), mkdir(bin, { recursive: true })]);
      await Promise.all([
        writeFile(
          path.join(project, "Fixture.lean"),
          "example : True := trivial\n"
        ),
        writeFile(
          path.join(bin, "lean"),
          "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
          { mode: 0o700 }
        ),
        writeFile(
          path.join(bin, "lake"),
          "#!/bin/sh\n[ \"$1:$2\" = lean:/project/Fixture.lean ] || exit 1\nprintf 'diagnostics ran\\n'\n",
          { mode: 0o700 }
        )
      ]);
      const command = await installCommand(fixture);
      await context.test(
        "missing Bubblewrap names its expected path",
        {
          skip:
            startupDiagnostic !== null &&
            `The missing-executable fixture requires a working sandbox: ${startupDiagnostic}`
        },
        async () => {
          await withInstalledClient(
            probe === null ? command : bubblewrap,
            probe === null
              ? []
              : [
                  ...sandboxArgs,
                  "--ro-bind",
                  "/usr/lib",
                  "/usr/lib",
                  "--ro-bind",
                  "/lib",
                  "/lib",
                  "--ro-bind-try",
                  "/lib64",
                  "/lib64",
                  "--dir",
                  "/usr/bin",
                  "--ro-bind",
                  fixture,
                  fixture,
                  "--ro-bind",
                  process.execPath,
                  "/node",
                  "--chdir",
                  fixture,
                  "--",
                  "/node",
                  command
                ],
            fixture,
            deadline,
            async (client) => {
              const invalid = await diagnostics(client, "Missing.txt");
              assert.deepEqual(invalid.structuredContent, {
                status: "invalid_input",
                output:
                  "Choose an existing project-relative .lean file without symlink components."
              });
              assert.equal(invalid.isError, true);
              const unavailable = await diagnostics(client, "Fixture.lean");
              assert.deepEqual(unavailable.structuredContent, {
                status: "unavailable",
                output: "Bubblewrap is missing at /usr/bin/bwrap."
              });
              assert.equal(unavailable.isError, true);
            }
          );
        }
      );
      await context.test(
        "a Bubblewrap startup failure retains the sandbox diagnostic",
        {
          skip:
            startupDiagnostic === null &&
            (probe === null
              ? `Bubblewrap is missing at ${bubblewrap}.`
              : "Bubblewrap starts on this host.")
        },
        async () => {
          assert.ok(startupDiagnostic !== null);
          await withInstalledClient(
            command,
            [],
            fixture,
            deadline,
            async (client) => {
              const invalid = await diagnostics(client, "Missing.txt");
              assert.deepEqual(invalid.structuredContent, {
                status: "invalid_input",
                output:
                  "Choose an existing project-relative .lean file without symlink components."
              });
              assert.equal(invalid.isError, true);
              const unavailable = await diagnostics(client, "Fixture.lean");
              assert.deepEqual(unavailable.structuredContent, {
                status: "unavailable",
                output: `Bubblewrap could not start the Linux sandbox.\n${startupDiagnostic}`
              });
              assert.equal(unavailable.isError, true);
            }
          );
        }
      );
      await context.test(
        "a working Bubblewrap starts the Lean probe and diagnostics",
        {
          skip:
            probe === null
              ? `Bubblewrap is missing at ${bubblewrap}.`
              : startupDiagnostic !== null &&
                `Bubblewrap cannot start: ${startupDiagnostic}`
        },
        async () => {
          await withInstalledClient(
            command,
            [],
            fixture,
            deadline,
            async (client) => {
              const result = await diagnostics(client, "Fixture.lean");
              assert.deepEqual(result.structuredContent, {
                status: "passed",
                output: "diagnostics ran"
              });
              assert.notEqual(result.isError, true);
              await writeFile(
                path.join(bin, "lean"),
                "#!/bin/sh\nprintf 'Lean (version 4.35.0, stub)\\n'\n"
              );
              const wrongVersion = await diagnostics(client, "Fixture.lean");
              assert.deepEqual(wrongVersion.structuredContent, {
                status: "unavailable",
                output: "The Linux sandbox must start official Lean 4.36.0."
              });
              assert.equal(wrongVersion.isError, true);
              await writeFile(
                path.join(bin, "lean"),
                "#!/bin/sh\nprintf 'Unexpected Lean probe result.\\n' >&2\nexit 1\n"
              );
              const failedLean = await diagnostics(client, "Fixture.lean");
              assert.deepEqual(failedLean.structuredContent, {
                status: "unavailable",
                output: "The Linux sandbox must start official Lean 4.36.0."
              });
              assert.equal(failedLean.isError, true);
            }
          );
        }
      );
    }
  }
);
