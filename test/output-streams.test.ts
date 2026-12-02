import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

import { installPackage } from "./support/install.ts";
import { connectSpawnedClient } from "./support/mcp.ts";
import { probeSandbox } from "./support/sandbox.ts";

const bubblewrapSkip = (): string | false => {
  let reason: string | false = "Lean diagnostics require Linux and Bubblewrap.";
  if (process.platform === "linux") {
    const probe = probeSandbox();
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
  },
  {
    name: "a failing toolchain keeps bwrap-prefixed stdout",
    file: "FailedPrefix.lean",
    command: "printf 'bwrap: user output'; exit 1",
    status: "failed",
    output: "bwrap: user output"
  },
  {
    name: "a passing toolchain keeps bwrap-prefixed stdout",
    file: "PassedPrefix.lean",
    command: "printf 'bwrap: user output'",
    status: "passed",
    output: "bwrap: user output"
  }
] as const;

const testTimeout = 60_000;
const diagnosticResult = z.object({ status: z.string(), output: z.string() });

const diagnostics = async (client: Client, file: string) =>
  await client.callTool(
    { name: "lean_diagnostics", arguments: { file } },
    { timeout: 10_000 }
  );

const finishAll = async (tasks: readonly Promise<unknown>[]) => {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
};

await test(
  "Lean diagnostics preserve the boundary between stdout and stderr",
  {
    skip:
      process.platform === "linux"
        ? (() => {
            const probe = spawnSync("/usr/bin/bwrap", ["--version"], {
              encoding: "utf-8",
              timeout: 5000
            });
            return probe.status === 0
              ? false
              : `Cannot execute /usr/bin/bwrap: ${probe.error?.message ?? (probe.stderr.trim() || `status ${probe.status}, signal ${probe.signal}`)}`;
          })()
        : "Lean diagnostics require Linux.",
    timeout: testTimeout
  },
  async (context) => {
    const testDeadline = performance.now() + testTimeout;
    const fixture = await mkdtemp(path.join(tmpdir(), "lean-output-streams-"));
    context.after(async () => {
      await rm(fixture, { recursive: true, force: true });
    });
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const broken = path.join(fixture, "broken-toolchain");
    await mkdir(project);
    await mkdir(bin, { recursive: true });
    await mkdir(path.join(broken, "bin"), { recursive: true });
    await finishAll(
      cases.map(async ({ file }) => {
        await writeFile(
          path.join(project, file),
          "example : True := trivial\n"
        );
      })
    );
    await installPackage(fixture, 15_000);
    await writeFile(
      path.join(bin, "lean"),
      "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
      { mode: 0o700 }
    );
    await writeFile(
      path.join(bin, "lake"),
      `#!/bin/sh
case "$1:$2" in
${cases.map(({ file, command }) => `  lean:/project/${file}) ${command} ;;`).join("\n")}
  *) exit 1 ;;
esac
`,
      { mode: 0o700 }
    );
    await writeFile(path.join(broken, "bin", "lean"), "#!/bin/sh\nexit 0\n", {
      mode: 0o600
    });
    await copyFile(path.join(bin, "lake"), path.join(broken, "bin", "lake"));
    const withClient = async (
      approvedToolchain: string,
      run: (client: Client) => Promise<void>
    ) => {
      await using cleanup = new AsyncDisposableStack();
      const child = spawn(
        path.join(fixture, "node_modules", ".bin", "lean-plugin"),
        [],
        {
          env: {
            ...getDefaultEnvironment(),
            LEAN_PLUGIN_PROJECT: project,
            LEAN_PLUGIN_TOOLCHAIN: approvedToolchain
          }
        }
      );
      const { client } = await connectSpawnedClient(cleanup, child, {
        name: "lean-output-streams-test",
        deadline: testDeadline,
        cleanExit: true
      });
      await run(client);
    };
    await context.test(
      "real Bubblewrap startup failure remains unavailable",
      async () => {
        await withClient(broken, async (client) => {
          const result = await diagnostics(client, "Both.lean");
          assert.equal(result.isError, true);
          const diagnostic = diagnosticResult.parse(result.structuredContent);
          assert.equal(diagnostic.status, "unavailable");
          assert.match(
            diagnostic.output,
            /^Bubblewrap could not start the Linux sandbox\.\nbwrap: /u
          );
        });
      }
    );
    const sandboxSkip = bubblewrapSkip();
    await context.test(
      "installed mock toolchain preserves output and status",
      { skip: sandboxSkip },
      async (mock) => {
        await withClient(toolchain, async (client) => {
          await finishAll(
            cases.map(async ({ name, file, status, output }) => {
              await mock.test(name, async () => {
                const result = await diagnostics(client, file);
                assert.deepEqual(result.structuredContent, { status, output });
                assert.equal(result.isError === true, status !== "passed");
              });
            })
          );
        });
      }
    );
    const officialToolchain = process.env.LEAN_PLUGIN_TOOLCHAIN ?? "";
    await context.test(
      "real Lean output beginning with bwrap remains a failed check",
      {
        skip:
          sandboxSkip === false && officialToolchain === ""
            ? "The official Lean toolchain is not configured."
            : sandboxSkip
      },
      async () => {
        await writeFile(
          path.join(project, "lean-toolchain"),
          "leanprover/lean4:v4.36.0\n"
        );
        await writeFile(
          path.join(project, "lakefile.toml"),
          'name = "Fixture"\n'
        );
        await writeFile(
          path.join(project, "lake-manifest.json"),
          '{"version":"1.2.0","packagesDir":".lake/packages","packages":[],"name":"Fixture","lakeDir":".lake"}\n'
        );
        await writeFile(
          path.join(project, "RealFailure.lean"),
          '#eval IO.println "bwrap: user output"\ndef invalid : Nat := "not a number"\n'
        );
        await withClient(officialToolchain, async (client) => {
          const result = await diagnostics(client, "RealFailure.lean");
          assert.equal(result.isError, true);
          const diagnostic = diagnosticResult.parse(result.structuredContent);
          assert.equal(diagnostic.status, "failed");
          assert.match(diagnostic.output, /^bwrap: user output\n/u);
          assert.match(diagnostic.output, /error:/u);
        });
      }
    );
  }
);
