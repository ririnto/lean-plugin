import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import type { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";

import { installPackage } from "./support/install.ts";
import { connectSpawnedClient } from "./support/mcp.ts";
import { probeSandbox } from "./support/sandbox.ts";

const withInstalledClient = async (
  fixture: string,
  enabled: boolean,
  run: (client: Client) => Promise<void>
) => {
  const child = spawn(path.join(fixture, "node_modules/.bin/lean-plugin"), {
    cwd: fixture,
    env: {
      ...getDefaultEnvironment(),
      LEAN_PLUGIN_PROJECT: path.join(fixture, "project"),
      LEAN_PLUGIN_TOOLCHAIN: path.join(fixture, "toolchain"),
      ...(enabled ? { LEAN_PLUGIN_DIAGNOSTICS_SHA256: "1" } : {})
    },
    stdio: ["pipe", "pipe", "inherit"]
  });
  await using cleanup = new AsyncDisposableStack();
  const { client } = await connectSpawnedClient(cleanup, child, {
    name: "lean-input-identity-test",
    waitFor: "exit-and-close",
    killWait: 3000,
    cleanExit: true
  });
  await run(client);
};

const diagnostics = async (client: Client) => {
  const result = await client.callTool(
    { name: "lean_diagnostics", arguments: { file: "Fixture.lean" } },
    { timeout: 10_000 }
  );
  assert.equal(result.isError, false);
  return z
    .object({ status: z.literal("passed"), output: z.string() })
    .parse(result.structuredContent).output;
};

const digestNote = (value: string) =>
  `Copied diagnostics file SHA-256: ${value}\nThis digest identifies those copied file bytes alone.\nIts scope excludes imports, toolchain files, the current workspace, an atomic snapshot, and the full set of inputs Lean reads.`;

await test(
  "installed diagnostics report the copied file digest only when enabled",
  {
    skip:
      process.platform !== "linux" &&
      "The digest check requires Linux and Bubblewrap.",
    timeout: 120_000
  },
  async (context) => {
    const probe = probeSandbox();
    if (probe.status === 0) {
      const fixture = await mkdtemp("/tmp/lean-input-identity-");
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await rm(fixture, { recursive: true, force: true });
      });
      const bin = path.join(fixture, "toolchain", "bin");
      const project = path.join(fixture, "project");
      const input = path.join(project, "Fixture.lean");
      const initial = "example : True := trivial\n";
      for (const outcome of await Promise.allSettled([
        mkdir(bin, { recursive: true }),
        mkdir(project)
      ])) {
        if (outcome.status === "rejected") {
          throw outcome.reason;
        }
      }
      for (const outcome of await Promise.allSettled([
        writeFile(input, initial),
        writeFile(
          path.join(bin, "lean"),
          "#!/bin/sh\nprintf 'Lean (version 4.36.0, input identity fixture)\\n'\n",
          { mode: 0o700 }
        ),
        writeFile(
          path.join(bin, "lake"),
          `#!/bin/sh
set -eu
[ "$1:$2" = "lean:/project/Fixture.lean" ] || exit 1
printf 'diagnostics ran\\n'
if [ "$(wc -c < "$2")" -gt 65536 ]; then
  head -c 540000 /dev/zero | tr '\\000' x
fi
`,
          { mode: 0o700 }
        )
      ])) {
        if (outcome.status === "rejected") {
          throw outcome.reason;
        }
      }
      await installPackage(fixture, 30_000);
      await withInstalledClient(fixture, true, async (client) => {
        assert.equal(
          await diagnostics(client),
          `diagnostics ran\n${digestNote("ca3b18ac67a04141bb636ac1a19ad6b114750c36be92e8ba33c8afaa860946c5")}`
        );
        await writeFile(input, `${initial}-- café ${"x".repeat(65_536)}\r\n`);
        const output = await diagnostics(client);
        assert.ok(output.startsWith("diagnostics ran\n"));
        assert.ok(output.includes("[output truncated]"));
        assert.ok(
          output.endsWith(
            `\n${digestNote("57bee03c9e214f50b15216053c7737214b1e6a49b50072f57b0f8e84440f5b32")}`
          )
        );
        assert.ok(Buffer.byteLength(output) <= 512 * 1024 + 64);
      });
      await writeFile(input, initial);
      await withInstalledClient(fixture, false, async (client) => {
        assert.equal(await diagnostics(client), "diagnostics ran");
      });
    } else {
      context.skip(
        `Bubblewrap cannot start: ${probe.error?.message ?? probe.stderr.trim()}`
      );
    }
  }
);
