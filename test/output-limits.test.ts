import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

const longLog = "head -c 1048699 /dev/zero | tr '\\000' x";
const truncationNotice = "[output truncated]";
const bubblewrap = "/usr/bin/bwrap";

const writeStub = async (executable: string, body: string) => {
  await writeFile(executable, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
};

await test(
  "bounded output preserves Lean check results",
  {
    skip:
      (process.platform !== "linux" &&
        "Lean verification requires Linux and Bubblewrap.") ||
      (!existsSync(bubblewrap) && `Bubblewrap is absent at ${bubblewrap}.`),
    timeout: 30_000
  },
  async (context) => {
    const sandbox = spawnSync(
      bubblewrap,
      [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--ro-bind",
        "/",
        "/",
        "--",
        "/bin/true"
      ],
      { encoding: "utf-8", timeout: 5000 }
    );
    if (sandbox.status !== 0) {
      const reason = sandbox.error?.message ?? sandbox.stderr.trim();
      assert.equal(process.env.LEAN_PLUGIN_TOOLCHAIN, undefined, reason);
      context.skip(`Bubblewrap could not start: ${reason}`);
      return;
    }
    const fixture = await mkdtemp(path.join(tmpdir(), "lean-plugin-limits-"));
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const lean = path.join(bin, "lean");
    const lake = path.join(bin, "lake");
    const client = new Client({
      name: "lean-plugin-output-limits-test",
      version: "0.0.0"
    });
    context.after(async () => {
      try {
        await client.close();
      } finally {
        await rm(fixture, { recursive: true, force: true });
      }
    });
    const repo = fileURLToPath(new URL("..", import.meta.url));
    await Promise.all([
      mkdir(project),
      mkdir(bin, { recursive: true }),
      symlink(
        path.join(repo, "node_modules"),
        path.join(fixture, "node_modules")
      ),
      writeFile(
        path.join(fixture, "package.json"),
        '{"type":"module","version":"0.0.0"}\n'
      )
    ]);
    await writeStub(lean, "printf 'Lean (version 4.36.0, stub)\\n'");
    execFileSync("pnpm", ["build", "--outDir", path.join(fixture, "dist")], {
      cwd: repo,
      stdio: "pipe"
    });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(fixture, "dist", "server.js")],
        env: {
          LEAN_PLUGIN_PROJECT: project,
          LEAN_PLUGIN_TOOLCHAIN: toolchain
        }
      })
    );
    const verify = async () => {
      const { structuredContent } = await client.callTool({
        name: "lean_verify",
        arguments: {}
      });
      return z
        .object({ status: z.string(), output: z.string() })
        .parse(structuredContent);
    };
    await context.test("success with a long log", async () => {
      await writeStub(
        lake,
        `echo 'check started'\n${longLog}\nprintf '\\ncheck complete\\n'`
      );
      const result = await verify();
      assert.equal(result.status, "passed");
      assert.ok(result.output.startsWith("check started\n"));
      assert.ok(result.output.includes(truncationNotice));
      assert.ok(result.output.endsWith("\ncheck complete"));
      assert.ok(Buffer.byteLength(result.output) <= 512 * 1024 + 64);
    });
    await context.test("failure with long logs and diagnostics", async () => {
      await writeStub(
        lake,
        `${longLog}\nprintf '\\ncheck log complete\\n'\n` +
          `echo 'Fixture.lean:2:1: error: failed proof' >&2\n(${longLog}) >&2\nprintf '\\nexpected a proof of True\\n' >&2\nexit 1`
      );
      const result = await verify();
      assert.equal(result.status, "failed");
      assert.equal(result.output.split(truncationNotice).length, 3);
      assert.ok(
        result.output.includes(
          "\ncheck log complete\nFixture.lean:2:1: error: failed proof\n"
        )
      );
      assert.ok(result.output.endsWith("\nexpected a proof of True"));
      assert.ok(Buffer.byteLength(result.output) <= 1024 * 1024 + 64);
    });

    await context.test(
      "retains middle diagnostics from both streams",
      async () => {
        await writeStub(
          lake,
          `(${longLog}; printf '\\nerror: Fixture.lean:9:2: failed replay\\nexpected True\\nreplay details\\n'; ${longLog})\n` +
            `(${longLog}; printf '\\nFixture.lean:12:4: error: type mismatch\\n  expected Nat\\n  got String\\n'; ${longLog}) >&2\nexit 1`
        );
        const result = await verify();
        assert.equal(result.status, "failed");
        assert.equal(result.output.split("[retained diagnostics]").length, 3);
        assert.ok(
          result.output.includes(
            "error: Fixture.lean:9:2: failed replay\nexpected True"
          )
        );
        assert.ok(
          result.output.includes(
            "Fixture.lean:12:4: error: type mismatch\n  expected Nat"
          )
        );
        assert.ok(Buffer.byteLength(result.output) <= 1024 * 1024 + 512);
      }
    );

    await context.test("reports diagnostic capture limits", async () => {
      await writeStub(
        lake,
        `${longLog}\nprintf '\\nerror: oversized diagnostic ';${longLog}; printf '\\n'\n` +
          'for number in 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17; do echo "error: fixture diagnostic $number"; done\n' +
          `${longLog}\nexit 1`
      );
      const result = await verify();
      assert.equal(result.status, "failed");
      assert.ok(result.output.includes("error: oversized diagnostic "));
      assert.ok(result.output.includes("[diagnostic line truncated]"));
      assert.ok(result.output.includes("error: fixture diagnostic 16"));
      assert.ok(!result.output.includes("error: fixture diagnostic 17"));
      assert.ok(result.output.includes("[diagnostic capture limit reached]"));
      assert.ok(Buffer.byteLength(result.output) <= 512 * 1024 + 49 * 1024);
    });

    await context.test("short output is unchanged", async () => {
      await writeStub(
        lake,
        "echo 'check complete'; echo 'short diagnostic' >&2"
      );
      assert.deepEqual(await verify(), {
        status: "passed",
        output: "check complete\nshort diagnostic"
      });
    });

    await context.test(
      "Lake's could-not-run result stays unavailable",
      async () => {
        await writeStub(lake, "echo 'check could not run' >&2; exit 2");
        assert.deepEqual(await verify(), {
          status: "unavailable",
          output: "check could not run"
        });
      }
    );

    await context.test(
      "long output does not preempt the phase timeout",
      async () => {
        await writeStub(lean, `${longLog}\nsleep 20`);
        const started = performance.now();
        const result = await verify();
        assert.deepEqual(result, {
          status: "unavailable",
          output: "The Linux sandbox must start official Lean 4.36.0."
        });
        const elapsed = performance.now() - started;
        assert.ok(
          elapsed >= 4500 && elapsed < 15_000,
          `Lean probe ran for ${elapsed} ms`
        );
      }
    );
  }
);
