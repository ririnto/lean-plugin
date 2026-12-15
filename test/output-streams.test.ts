import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtempDisposable,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { Client } from "@modelcontextprotocol/client";
import { z } from "zod/v4";

import { finishAll, installPackage } from "./support/install.ts";
import { connectSpawnedClient, spawnVerifier } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { writeToolchain } from "./support/staging.ts";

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
        : "The Bubblewrap stream cases require Linux.",
    timeout: testTimeout
  },
  async (context) => {
    const testDeadline = performance.now() + testTimeout;
    await using directory = await mkdtempDisposable(
      path.join(tmpdir(), "lean-output-streams-")
    );
    const fixture = directory.path;
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const broken = path.join(fixture, "broken-toolchain");
    await mkdir(project);
    await writeFile(path.join(project, "lakefile.toml"), 'name = "Fixture"\n');
    await mkdir(path.join(broken, "bin"), { recursive: true });
    await finishAll(
      cases.map(async ({ file }) => {
        await writeFile(
          path.join(project, file),
          "example : True := trivial\n"
        );
      })
    );
    const executable = await installPackage(fixture, 15_000);
    await writeToolchain(
      toolchain,
      `#!/bin/sh
case "$1:$2" in
${cases.map(({ file, command }) => `  lean:/project/${file}) ${command} ;;`).join("\n")}
  *) exit 1 ;;
esac
`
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
      const child = spawnVerifier(executable, project, approvedToolchain);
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
    const skip = sandboxSkip();
    await context.test(
      "installed mock toolchain preserves output and status",
      { skip, concurrency: 2 },
      async (mock) => {
        await withClient(toolchain, async (client) => {
          await finishAll(
            cases.map(async ({ name, file, status, output }) => {
              await mock.test(name, async () => {
                const result = await diagnostics(client, file);
                assert.deepEqual(
                  result.structuredContent,
                  status === "unavailable"
                    ? { project, status, output }
                    : {
                        project,
                        status,
                        output,
                        diagnostics: [],
                        diagnosticsTruncated: false
                      }
                );
                assert.equal(result.isError === true, status !== "passed");
              });
            })
          );
        });
      }
    );
    const officialToolchain = process.env.LEAN_SYSROOT ?? "";
    await context.test(
      "real Lean output beginning with bwrap remains a failed check",
      {
        skip:
          skip === false && officialToolchain === ""
            ? "The official Lean toolchain is not configured."
            : skip
      },
      async () => {
        await writeFile(
          path.join(project, "lean-toolchain"),
          "leanprover/lean4:nightly-2026-12-09\n"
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
          assert.partialDeepStrictEqual(result.structuredContent, {
            diagnostics: [
              { file: "RealFailure.lean", line: 1, severity: "information" },
              { file: "RealFailure.lean", line: 2, severity: "error" }
            ],
            diagnosticsTruncated: false
          });
        });
      }
    );
  }
);
