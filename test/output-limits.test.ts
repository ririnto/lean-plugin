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
    if (sandbox.status === 0) {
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
      const verify = async () =>
        z
          .object({
            structuredContent: z.object({
              status: z.string(),
              output: z.string()
            })
          })
          .parse(await client.callTool({ name: "lean_verify", arguments: {} }))
          .structuredContent;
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
      await context.test(
        "drops a partial UTF-8 character at the head end",
        async () => {
          const complete = "한🙂";
          const padding = 64 * 1024 - Buffer.byteLength(complete) - 2;
          await writeStub(
            lake,
            `printf '%${padding}s%s' '' '${complete}글'\n${longLog}`
          );
          const result = await verify();
          assert.equal(result.status, "passed");
          assert.ok(
            !result.output.includes("\uFFFD"),
            "The head contains U+FFFD."
          );
          assert.ok(
            result.output.includes(`${complete}\n${truncationNotice}\n`)
          );
        }
      );
      await context.test(
        "drops a partial UTF-8 character at the tail start",
        async () => {
          const complete = "한🙂";
          const end = "끝";
          const padding =
            448 * 1024 - Buffer.byteLength(`${complete}${end}`) - 1;
          await writeStub(
            lake,
            `${longLog}\nprintf '말%s%${padding}s%s' '${complete}' '' '${end}'`
          );
          const result = await verify();
          assert.equal(result.status, "passed");
          assert.ok(
            !result.output.includes("\uFFFD"),
            "The tail contains U+FFFD."
          );
          assert.ok(
            result.output.includes(`\n${truncationNotice}\n${complete}`)
          );
          assert.ok(result.output.endsWith(end));
        }
      );
      await context.test(
        "keeps UTF-8 characters that align with the output limits",
        async () => {
          const head = "한🙂";
          const tail = "💡끝";
          const headPadding = 64 * 1024 - Buffer.byteLength(head);
          const tailPadding = 448 * 1024 - Buffer.byteLength(tail) - 1;
          await writeStub(
            lake,
            `printf '%${headPadding}s%s' '' '${head}'\n${longLog}\nprintf '%s%${tailPadding}sx' '${tail}' ''`
          );
          const result = await verify();
          assert.equal(result.status, "passed");
          assert.ok(
            result.output.includes(`${head}\n${truncationNotice}\n${tail}`)
          );
        }
      );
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
      await context.test(
        "keeps a critical seventeenth middle diagnostic",
        async () => {
          await writeStub(
            lake,
            `${longLog}\nprintf '\\n'\n` +
              'for number in $(seq 1 16); do echo "error: earlier diagnostic $number"; done\n' +
              `printf 'Fixture.lean:17:4: error: critical diagnostic seventeen\\nexpected Nat\\ngot String\\n'\n${longLog}\nexit 1`
          );
          const result = await verify();
          assert.equal(result.status, "failed");
          for (let number = 1; number <= 16; number += 1) {
            assert.ok(
              result.output.includes(`error: earlier diagnostic ${number}\n`)
            );
          }
          assert.ok(
            result.output.includes(
              "Fixture.lean:17:4: error: critical diagnostic seventeen\nexpected Nat\ngot String"
            )
          );
          assert.ok(
            !result.output.includes("diagnostics dropped by byte budget")
          );
        }
      );
      await context.test(
        "raw head and tail diagnostics do not spend the byte budget",
        async () => {
          await writeStub(
            lake,
            "for number in $(seq 1 50); do printf 'error: head %02d%1009s\\n' \"$number\" ''; done\n" +
              `${longLog}\nprintf '\\nerror: middle diagnostic\\ncontext one\\ncontext two\\n'\n${longLog}\nprintf '\\n'\n` +
              "for number in $(seq 1 50); do printf 'error: tail %02d%1009s\\n' \"$number\" ''; done\nexit 1"
          );
          const result = await verify();
          assert.equal(result.status, "failed");
          assert.ok(result.output.includes("error: head 50"));
          assert.ok(result.output.includes("error: tail 50"));
          assert.ok(
            result.output.includes(
              "[retained diagnostics]\nerror: middle diagnostic\ncontext one\ncontext two\n[end retained diagnostics]"
            )
          );
        }
      );
      await context.test(
        "counts budget drops and keeps later diagnostics that fit",
        async () => {
          await writeStub(
            lake,
            `${longLog}\nprintf '\\nerror: oversized diagnostic '; ${longLog}; printf '\\n'\n` +
              "for number in $(seq 1 48); do printf 'error: fixed %02d%1008s\\n' \"$number\" ''; done\n" +
              `printf 'error: fits after overflow\\ncontext one\\ncontext two\\n'\n${longLog}\nexit 1`
          );
          const result = await verify();
          assert.equal(result.status, "failed");
          assert.ok(result.output.includes("error: oversized diagnostic "));
          assert.ok(result.output.includes("[diagnostic line truncated]"));
          assert.ok(result.output.includes("error: fixed 46"));
          assert.ok(!result.output.includes("error: fixed 47"));
          assert.ok(!result.output.includes("error: fixed 48"));
          assert.ok(result.output.includes("error: fits after overflow"));
          assert.ok(
            result.output.includes("[diagnostics dropped by byte budget: 2]")
          );
          assert.ok(
            Buffer.byteLength(result.output) <= 512 * 1024 + 48 * 1024 + 128
          );
        }
      );
      await context.test(
        "drops a partial UTF-8 character at a clipped diagnostic line end",
        async () => {
          const header = "error: ";
          const complete = "한🙂";
          const padding = 1024 - Buffer.byteLength(`${header}${complete}`) - 2;
          await writeStub(
            lake,
            `echo 'stdout 한🙂'\n(${longLog}; printf '\\n%s%${padding}s%s\\n' '${header}' '' '${complete}💡'; ${longLog}) >&2\nexit 1`
          );
          const result = await verify();
          assert.equal(result.status, "failed");
          assert.ok(result.output.startsWith("stdout 한🙂\n"));
          assert.ok(
            !result.output.includes("\uFFFD"),
            "The diagnostic contains U+FFFD."
          );
          assert.ok(
            result.output.includes(`${complete} [diagnostic line truncated]\n`)
          );
        }
      );
      await context.test("short output is unchanged", async () => {
        await writeStub(
          lake,
          "echo 'check complete 한🙂'; echo 'short diagnostic 끝💡' >&2"
        );
        assert.deepEqual(await verify(), {
          status: "passed",
          output: "check complete 한🙂\nshort diagnostic 끝💡"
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
          assert.deepEqual(await verify(), {
            status: "unavailable",
            output: "lean version timed out after 5 seconds."
          });
          const elapsed = performance.now() - started;
          assert.ok(
            elapsed >= 4500 && elapsed < 15_000,
            `Lean probe ran for ${elapsed} ms`
          );
        }
      );
    } else {
      context.skip(
        `Bubblewrap could not start: ${sandbox.error?.message ?? (sandbox.stderr.trim() || `status ${sandbox.status}, signal ${sandbox.signal}`)}`
      );
    }
  }
);
