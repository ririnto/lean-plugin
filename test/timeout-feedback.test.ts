import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

import { installPackage } from "./support/install.ts";
import { connectSpawnedClient } from "./support/mcp.ts";
import {
  ownedDescendants,
  readProcessFile,
  waitFor
} from "./support/process.ts";
import { probeSandbox } from "./support/sandbox.ts";

const testTimeout = 175_000;
const cases = [
  {
    name: "reports the five-second Lean probe timeout",
    mode: "probe",
    exitStatus: "unavailable",
    output: "lean version timed out after 5 seconds.",
    limit: 5000,
    sleeper: "sleep\u000020\u0000"
  },
  {
    name: "reports the 120-second Lake diagnostics timeout",
    mode: "diagnostics",
    exitStatus: "unavailable",
    output: "lake diagnostics timed out after 120 seconds.",
    limit: 120_000,
    sleeper: "sleep\u0000150\u0000"
  },
  {
    name: "diagnostics that finish in time still pass",
    mode: "control",
    exitStatus: "passed",
    output: "diagnostics completed",
    limit: 0,
    sleeper: null
  }
] as const;

await test(
  "the installed verifier reports timeout phases and limits",
  { timeout: testTimeout },
  async (context) => {
    const deadline = performance.now() + testTimeout;
    let skip: string | false = "Lean shutdown checks require Linux.";
    if (process.platform === "linux") {
      const probe = probeSandbox();
      skip =
        probe.status === 0
          ? false
          : `Bubblewrap cannot start: ${probe.error?.message ?? probe.stderr.trim()}`;
    }
    await using cleanup = new AsyncDisposableStack();
    const root =
      skip === false ? await mkdtemp("/tmp/lean-timeout-feedback-") : null;
    const fixture =
      root === null
        ? null
        : {
            root,
            project: path.join(root, "project"),
            staging: path.join(root, "staging"),
            preload: path.join(root, "staging.mjs")
          };
    if (fixture !== null) {
      cleanup.defer(async () => {
        await rm(fixture.root, { recursive: true, force: true });
      });
      await Promise.all([mkdir(fixture.project), mkdir(fixture.staging)]);
      await Promise.all([
        writeFile(
          path.join(fixture.project, "Fixture.lean"),
          "example : True := trivial\n"
        ),
        writeFile(
          fixture.preload,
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
        )
      ]);
      await installPackage(fixture.root, 15_000);
    }
    await Promise.all(
      cases.map(async (scenario) => {
        await context.test(scenario.name, { skip }, async () => {
          assert.ok(fixture !== null);
          const toolchain = path.join(fixture.root, scenario.mode);
          await mkdir(path.join(toolchain, "bin"), { recursive: true });
          await Promise.all([
            writeFile(
              path.join(toolchain, "bin", "lean"),
              scenario.mode === "probe"
                ? "#!/bin/sh\nsleep 20\n"
                : "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
              { mode: 0o700 }
            ),
            writeFile(
              path.join(toolchain, "bin", "lake"),
              scenario.mode === "diagnostics"
                ? "#!/bin/sh\nprintf 'diagnostics started\\n' > active\nsleep 150\n"
                : "#!/bin/sh\nprintf 'diagnostics completed\\n'\n",
              { mode: 0o700 }
            )
          ]);
          const child = spawn(
            process.execPath,
            [
              "--import",
              fixture.preload,
              path.join(fixture.root, "node_modules", ".bin", "lean-plugin")
            ],
            {
              env: {
                ...getDefaultEnvironment(),
                LEAN_PLUGIN_PROJECT: fixture.project,
                LEAN_PLUGIN_TOOLCHAIN: toolchain
              }
            }
          );
          const stderr: Buffer[] = [];
          await using serverCleanup = new AsyncDisposableStack();
          const { client, waitForExit } = await connectSpawnedClient(
            serverCleanup,
            child,
            {
              name: "lean-timeout-feedback-test",
              deadline,
              onStderr: (chunk) => {
                stderr.push(chunk);
              }
            }
          );
          const { pid } = child;
          assert.ok(pid !== undefined);
          const started = performance.now();
          const [result, processes] = await Promise.allSettled([
            client.callTool(
              { name: "lean_diagnostics", arguments: { file: "Fixture.lean" } },
              { timeout: scenario.limit + 12_000 }
            ),
            scenario.sleeper === null
              ? []
              : waitFor(
                  async () => {
                    const running = await Promise.all(
                      Array.from(await ownedDescendants(pid), async (id) => ({
                        id,
                        command: await readProcessFile(`/proc/${id}/cmdline`)
                      }))
                    );
                    const stages = await readdir(fixture.staging);
                    return (scenario.mode === "probe"
                      ? stages.length === 0
                      : stages.some((entry) =>
                          existsSync(
                            path.join(
                              fixture.staging,
                              entry,
                              "project",
                              "active"
                            )
                          )
                        )) &&
                      running.some(
                        ({ command }) => command === scenario.sleeper
                      )
                      ? running.filter(({ command }) => command !== "")
                      : null;
                  },
                  scenario.name,
                  Math.min(deadline, performance.now() + 4000)
                )
          ]);
          assert.equal(
            result.status,
            "fulfilled",
            String(result.status === "rejected" && result.reason)
          );
          assert.equal(
            processes.status,
            "fulfilled",
            String(processes.status === "rejected" && processes.reason)
          );
          assert.deepEqual(result.value.structuredContent, {
            status: scenario.exitStatus,
            output: scenario.output
          });
          assert.equal(
            result.value.isError === true,
            scenario.exitStatus !== "passed"
          );
          assert.ok(performance.now() - started >= scenario.limit);
          assert.deepEqual(await readdir(fixture.staging), []);
          await waitFor(
            async () => {
              const remaining = await ownedDescendants(pid);
              const gone = await Promise.all(
                processes.value.map(
                  async ({ id, command }) =>
                    (await readProcessFile(`/proc/${id}/cmdline`)) !== command
                )
              );
              return remaining.length === 0 && gone.every(Boolean)
                ? true
                : null;
            },
            "the owned toolchain processes to end",
            Math.min(deadline, performance.now() + 5000)
          );
          child.stdin.end();
          assert.ok(
            await waitForExit(Math.min(deadline, performance.now() + 5000)),
            "The installed server did not exit."
          );
          assert.equal(
            child.exitCode,
            0,
            Buffer.concat(stderr).toString("utf-8")
          );
        });
      })
    );
  }
);
