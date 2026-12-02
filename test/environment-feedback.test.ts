import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import type { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

import { installPackage } from "./support/install.ts";
import { connectSpawnedClient } from "./support/mcp.ts";

const bubblewrap = "/usr/bin/bwrap";
const sandboxArgs = ["--unshare-all", "--die-with-parent", "--new-session"];
const testTimeout = 60_000;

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
  await using cleanup = new AsyncDisposableStack();
  const { client } = await connectSpawnedClient(cleanup, child, {
    name: "lean-environment-feedback-test",
    deadline,
    cleanExit: true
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
      const command = await installPackage(fixture, 15_000);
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
