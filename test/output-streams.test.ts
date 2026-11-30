import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

const bubblewrapSkip = (): string | false => {
  let reason: string | false = "Lean diagnostics require Linux and Bubblewrap.";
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
    const source = path.join(fixture, "source");
    const repo = fileURLToPath(new URL("..", import.meta.url));
    await mkdir(project);
    await mkdir(bin, { recursive: true });
    await mkdir(path.join(broken, "bin"), { recursive: true });
    await mkdir(source);
    await finishAll([
      ...["assets", "src"].map(async (entry) => {
        await cp(path.join(repo, entry), path.join(source, entry), {
          recursive: true
        });
      }),
      ...[
        "LICENSE",
        "README.md",
        "package.json",
        "pnpm-workspace.yaml",
        "tsconfig.json"
      ].map(async (entry) => {
        await copyFile(path.join(repo, entry), path.join(source, entry));
      }),
      ...cases.map(async ({ file }) => {
        await writeFile(
          path.join(project, file),
          "example : True := trivial\n"
        );
      })
    ]);
    await symlink(
      path.join(repo, "node_modules"),
      path.join(source, "node_modules")
    );
    await writeFile(path.join(fixture, "package.json"), "{}\n");
    const artifact = path.join(fixture, "lean-plugin.tgz");
    execFileSync("pnpm", ["pack", "--out", artifact], {
      cwd: source,
      timeout: 15_000
    });
    execFileSync(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", artifact],
      { cwd: fixture, timeout: 20_000 }
    );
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
              Math.min(testDeadline, performance.now() + 5000)
            );
            if (
              !graceful &&
              child.exitCode === null &&
              child.signalCode === null
            ) {
              child.kill("SIGKILL");
            }
            assert.ok(
              graceful || (await waitForExit(testDeadline)),
              "The owned server child is still alive at the test deadline."
            );
            assert.ok(
              graceful,
              "The owned server exceeded its shutdown grace period."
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
        name: "lean-output-streams-test",
        version: "1.0.0"
      });
      cleanup.defer(async () => {
        await client.close();
      });
      await once(child, "spawn");
      await client.connect(
        new StdioServerTransport(child.stdout, child.stdin),
        {
          timeout: 5000
        }
      );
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
