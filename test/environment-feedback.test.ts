import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import { checkTool } from "./support/mcp.ts";
import { probeSandbox, sandboxSkip } from "./support/sandbox.ts";
import { prepareInstalledProject, writeToolchain } from "./support/staging.ts";

const bubblewrap = "/usr/bin/bwrap";
const initial = "example : True := trivial\n";
const digestNote = (value: string) =>
  `Copied diagnostics file SHA-256: ${value}\nThis digest identifies those copied file bytes alone.\nIts scope excludes imports, toolchain files, the current workspace, an atomic snapshot, and the full set of inputs Lean reads.`;

const assertLongDigest = (output: string) => {
  const digest = digestNote(
    "57bee03c9e214f50b15216053c7737214b1e6a49b50072f57b0f8e84440f5b32"
  );
  assert.ok(output.startsWith("diagnostics ran\n"));
  assert.ok(output.includes("[output truncated]"));
  assert.ok(output.endsWith(`\n${digest}`));
  assert.ok(Buffer.byteLength(output) <= 512 * 1024 + 64);
};

const prepareDiagnostics = async (cleanup: AsyncDisposableStack) => {
  const fixture = await prepareInstalledProject(
    cleanup,
    "/tmp/lean-environment-feedback-",
    { "Fixture.lean": initial }
  );
  const toolchain = await writeToolchain(
    path.join(fixture.root, "toolchain"),
    `#!/bin/sh
set -eu
[ "$1:$2" = lean:/project/Fixture.lean ] || exit 1
printf 'diagnostics ran\\n'
if [ "$(wc -c < "$2")" -gt 65536 ]; then
printf '%0540000d' 0 | tr 0 x
fi
`
  );
  return { fixture, toolchain };
};

const connection = {
  name: "lean-environment-feedback-test",
  cleanExit: true,
  waitFor: "exit-and-close",
  killWait: 3000
} as const;

await test(
  "the installed verifier reports Bubblewrap and Lean environment failures",
  {
    skip: process.platform !== "linux" && "The verifier requires Linux.",
    timeout: 120_000,
    concurrency: false
  },
  async (context) => {
    const probe = existsSync(bubblewrap) ? probeSandbox() : null;
    const startup =
      probe?.status === 1 && probe.stderr.startsWith("bwrap:")
        ? probe.stderr.split("\n", 1).join("").trimEnd()
        : null;
    if (probe !== null && probe.status !== 0 && startup === null) {
      context.skip(
        `Bubblewrap probe produced no startup diagnostic: ${probe.error?.message ?? probe.stderr.trim()}`
      );
      return;
    }
    await using cleanup = new AsyncDisposableStack();
    const { fixture, toolchain } = await prepareDiagnostics(cleanup);
    const { root, executable } = fixture;
    const launch = { cwd: root };
    const binds = ["/usr/lib", "/lib", root].flatMap((dir) => [
      "--ro-bind",
      dir,
      dir
    ]);
    const hidden = {
      ...launch,
      command: bubblewrap,
      args: [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        ...binds,
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--dir",
        "/usr/bin",
        "--ro-bind",
        process.execPath,
        "/node",
        "--chdir",
        root,
        "--",
        "/node",
        executable
      ]
    };
    const noSandbox =
      (probe === null || startup !== null) && "Bubblewrap cannot start.";
    const badLean =
      "The Linux sandbox must start official Lean 4.38.0-nightly-2026-12-09.";
    const rows = [
      [
        "missing Bubblewrap",
        startup !== null && "A working sandbox is required to hide Bubblewrap.",
        probe === null ? launch : hidden,
        "unavailable",
        "Bubblewrap is missing at /usr/bin/bwrap."
      ],
      [
        "Bubblewrap startup failure",
        startup === null && "No Bubblewrap startup error.",
        launch,
        "unavailable",
        `Bubblewrap could not start the Linux sandbox.\n${startup}`
      ],
      ["working Bubblewrap", noSandbox, launch, "passed", "diagnostics ran"]
    ] as const;
    const run = async (row: (typeof rows)[number]) => {
      const [name, skip, args, status, output] = row;
      await context.test(name, { skip }, async () => {
        await using server = new AsyncDisposableStack();
        const { client } = await fixture.start(
          server,
          toolchain,
          connection,
          args
        );
        if (
          name === "missing Bubblewrap" ||
          name === "Bubblewrap startup failure"
        ) {
          const missing = await checkTool(client, "Missing.txt", 5000);
          assert.deepEqual(missing, {
            status: "invalid_input",
            output:
              "Choose an existing project-relative .lean file without symlink components."
          });
        }
        const observed = await checkTool(client, "Fixture.lean", 10_000);
        assert.deepEqual(
          observed,
          status === "passed"
            ? {
                project: fixture.project,
                status,
                output,
                diagnostics: [],
                diagnosticsTruncated: false
              }
            : { project: fixture.project, status, output }
        );
        if (name === "working Bubblewrap") {
          const expectUnavailable = async (body: string) => {
            await writeFile(path.join(toolchain, "bin", "lean"), body);
            assert.deepEqual(await checkTool(client, "Fixture.lean", 10_000), {
              project: fixture.project,
              status: "unavailable",
              output: badLean
            });
          };
          await expectUnavailable(
            "#!/bin/sh\nprintf 'Lean (version 4.38.0-nightly-2026-12-08, stub)\\n'\n"
          );
          await expectUnavailable(
            "#!/bin/sh\nprintf 'Unexpected Lean probe result.\\n' >&2\nexit 1\n"
          );
        }
      });
    };
    await Promise.all(rows.map(run));
  }
);

await test(
  "installed diagnostics report the copied file digest only when enabled",
  { skip: sandboxSkip(), timeout: 120_000 },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const { fixture, toolchain } = await prepareDiagnostics(cleanup);
    const input = path.join(fixture.project, "Fixture.lean");
    const launch = { cwd: fixture.root };
    {
      await using server = new AsyncDisposableStack();
      const { client } = await fixture.start(server, toolchain, connection, {
        ...launch,
        env: { LEAN_PLUGIN_DIAGNOSTICS_SHA256: "1" }
      });
      assert.deepEqual(await checkTool(client, "Fixture.lean", 10_000), {
        project: fixture.project,
        status: "passed",
        diagnostics: [],
        diagnosticsTruncated: false,
        output: `diagnostics ran\n${digestNote("ca3b18ac67a04141bb636ac1a19ad6b114750c36be92e8ba33c8afaa860946c5")}`
      });
      await writeFile(input, `${initial}-- café ${"x".repeat(65_536)}\r\n`);
      const long = await checkTool(client, "Fixture.lean", 10_000);
      assert.equal(long.status, "passed");
      assertLongDigest(long.output);
    }
    await writeFile(input, initial);
    const { client } = await fixture.start(
      cleanup,
      toolchain,
      connection,
      launch
    );
    assert.deepEqual(await checkTool(client, "Fixture.lean", 10_000), {
      project: fixture.project,
      status: "passed",
      diagnostics: [],
      diagnosticsTruncated: false,
      output: "diagnostics ran"
    });
  }
);
