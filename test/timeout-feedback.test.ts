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

const repo = fileURLToPath(new URL("..", import.meta.url));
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
  const children = String.prototype.trim
    .call(await readProcessFile(`/proc/${pid}/task/${pid}/children`))
    .split(/\s+/u)
    .filter(Boolean)
    .map(Number);
  return [
    children,
    ...(await Promise.all(children.map(ownedDescendants)))
  ].flat();
};

const waitFor = async <T>(
  probe: () => Promise<T | null>,
  description: string,
  until: number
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

await test(
  "the installed verifier reports timeout phases and limits",
  { timeout: testTimeout },
  async (context) => {
    const deadline = performance.now() + testTimeout;
    let skip: string | false = "Lean shutdown checks require Linux.";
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
      const source = path.join(fixture.root, "source");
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
        symlink(
          path.join(repo, "node_modules"),
          path.join(source, "node_modules")
        ),
        writeFile(path.join(fixture.root, "package.json"), "{}\n")
      ]);
      const archive = path.join(fixture.root, "lean-plugin.tgz");
      execFileSync("pnpm", ["pack", "--out", archive], {
        cwd: source,
        timeout: 15_000
      });
      execFileSync(
        "npm",
        ["install", "--ignore-scripts", "--no-audit", "--no-fund", archive],
        { cwd: fixture.root, timeout: 15_000 }
      );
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
          const timer = new AbortController();
          const waitForExit = async (until: number) =>
            await Promise.race([
              exited.promise,
              delay(Math.max(0, until - performance.now()), false, {
                signal: timer.signal
              })
            ]);
          await using serverCleanup = new AsyncDisposableStack();
          serverCleanup.defer(async () => {
            try {
              child.stdin.end();
              if (child.pid !== undefined) {
                const graceful = await waitForExit(
                  Math.min(deadline, performance.now() + 5000)
                );
                if (
                  !graceful &&
                  child.exitCode === null &&
                  child.signalCode === null
                ) {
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
            name: "lean-timeout-feedback-test",
            version: "1.0.0"
          });
          serverCleanup.defer(async () => {
            await client.close();
          });
          await once(child, "spawn");
          await client.connect(
            new StdioServerTransport(child.stdout, child.stdin),
            {
              timeout: 5000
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
