import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

const repo = fileURLToPath(new URL("..", import.meta.url));
const run = async (command: string, args: string[], cwd?: string) => {
  const timeout = 15_000;
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL"
  });
  const timer = new AbortController();
  const deadline = delay(timeout + 5000, null, { signal: timer.signal });
  const output = Promise.allSettled([
    text(child.stdout),
    text(child.stderr),
    once(child, "close", { signal: timer.signal })
  ]);
  try {
    const [exit] = (await Promise.race([
      Promise.allSettled([once(child, "exit", { signal: timer.signal })]),
      deadline
    ])) ?? [null];
    if (exit === null) {
      throw new Error(
        `Timed out waiting for ${command} to exit after SIGKILL.`
      );
    }
    if (exit.status === "rejected") {
      throw exit.reason instanceof Error
        ? exit.reason
        : new Error(`Could not run ${command}.`, { cause: exit.reason });
    }
    const drained = await Promise.race([output, deadline]);
    if (drained === null) {
      throw new Error(
        `Timed out draining stdout and stderr and waiting for close from ${command}.`
      );
    }
    const [stdout, stderr, closed] = drained;
    if (closed.status === "rejected") {
      throw closed.reason instanceof Error
        ? closed.reason
        : new Error(`Could not close ${command}.`, { cause: closed.reason });
    }
    if (stdout.status !== "fulfilled" || stderr.status !== "fulfilled") {
      throw new Error(`Could not read output from ${command}.`);
    }
    if (child.exitCode !== 0) {
      throw new Error(
        stderr.value.trim() ||
          stdout.value.trim() ||
          `${command} exited with ${String(child.exitCode ?? child.signalCode)}.`
      );
    }
  } finally {
    timer.abort();
    child.stdout.destroy();
    child.stderr.destroy();
  }
};

await test(
  "the installed verifier checks a disposable workspace without exposing the host fixture",
  {
    skip:
      process.platform === "linux"
        ? await (async () => {
            try {
              await run("/usr/bin/bwrap", [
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
              ]);
              return false;
            } catch (error) {
              return `Bubblewrap cannot start: ${error instanceof Error ? error.message : String(error)}`;
            }
          })()
        : "Workspace isolation requires Linux and Bubblewrap.",
    timeout: 60_000
  },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const fixture = await mkdtemp("/tmp/workspace-isolation-");
    cleanup.defer(async () => {
      await rm(fixture, { recursive: true, force: true });
    });
    const source = path.join(fixture, "source");
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const inside = `${path.basename(fixture)}.txt`;
    const outside = path.join(fixture, "host-only.txt");
    await mkdir(source);
    await mkdir(project);
    await mkdir(bin, { recursive: true });
    const preparationErrors: unknown[] = [];
    for (const result of await Promise.allSettled([
      ...[
        "assets",
        "package.json",
        "pnpm-workspace.yaml",
        "src",
        "tsconfig.json"
      ].map(async (entry) => {
        await cp(path.join(repo, entry), path.join(source, entry), {
          recursive: true
        });
      }),
      symlink(
        path.join(repo, "node_modules"),
        path.join(source, "node_modules")
      ),
      writeFile(path.join(fixture, "package.json"), "{}\n"),
      writeFile(outside, "Synthetic host-only file.\n"),
      writeFile(path.join(project, inside), "Synthetic mounted file.\n"),
      writeFile(path.join(project, "outside-path.txt"), `${outside}\n`),
      symlink(outside, path.join(project, "outside-link.txt")),
      symlink(inside, path.join(project, "inside-link.txt")),
      writeFile(
        path.join(bin, "lean"),
        "#!/bin/sh\nprintf 'Lean (version 4.36.0, workspace isolation fixture)\\n'\n",
        { mode: 0o700 }
      ),
      writeFile(
        path.join(bin, "lake"),
        `#!/bin/sh
set -eu
[ "$#" -eq 1 ] && [ "$1" = check ] || exit 1
IFS= read -r mounted < '${inside}'
[ "$mounted" = 'Synthetic mounted file.' ] || exit 1
IFS= read -r outside_path < outside-path.txt
if (IFS= read -r outside < "$outside_path") 2>outside-error.txt; then
  exit 1
fi
if [ ! -L outside-link.txt ] || [ ! -L inside-link.txt ]; then
  printf 'A staged symlink was replaced.\\n' >&2
  exit 1
fi
if (: < outside-link.txt) 2>outside-link-error.txt; then
  printf 'The synthetic outside link could be opened.\\n' >&2
  exit 1
fi
IFS= read -r linked < inside-link.txt
[ "$linked" = 'Synthetic mounted file.' ] || exit 1
printf 'copy marker\\n' > marker.txt
IFS= read -r marker < marker.txt
[ "$marker" = 'copy marker' ] || exit 1
printf 'mounted file read\\noutside file unavailable\\noutside link unavailable\\ninside link read\\ncopy marker written\\n'
`,
        { mode: 0o700 }
      )
    ])) {
      if (result.status === "rejected") {
        preparationErrors.push(result.reason);
      }
    }
    if (preparationErrors.length > 0) {
      throw new AggregateError(
        preparationErrors,
        "Could not prepare the workspace fixture."
      );
    }
    const artifact = path.join(fixture, "lean-plugin.tgz");
    await run("pnpm", ["pack", "--out", artifact], source);
    await run(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", artifact],
      fixture
    );
    const child = spawn(
      path.join(fixture, "node_modules/.bin/lean-plugin"),
      [],
      {
        env: {
          ...getDefaultEnvironment(),
          LEAN_PLUGIN_PROJECT: project,
          LEAN_PLUGIN_TOOLCHAIN: toolchain
        },
        stdio: ["pipe", "pipe", "inherit"]
      }
    );
    const timer = new AbortController();
    const closed = Promise.allSettled([
      once(child, "close", { signal: timer.signal })
    ]);
    const waitForClose = async () =>
      await Promise.race([closed, delay(5000, null, { signal: timer.signal })]);
    cleanup.defer(async () => {
      try {
        child.stdin.end();
        let outcome = await waitForClose();
        if (
          outcome === null &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          child.kill("SIGKILL");
        }
        outcome ??= await waitForClose();
        assert.ok(
          outcome !== null,
          "The installed server did not close its process and streams."
        );
        assert.equal(outcome[0]?.status, "fulfilled");
        assert.equal(
          child.exitCode,
          0,
          "The installed server did not exit cleanly."
        );
      } finally {
        timer.abort();
        child.stdin.destroy();
        child.stdout.destroy();
      }
    });
    const client = new Client({
      name: "lean-workspace-isolation-test",
      version: "0.0.0"
    });
    cleanup.defer(async () => {
      await client.close();
    });
    await once(child, "spawn");
    await client.connect(new StdioServerTransport(child.stdout, child.stdin), {
      timeout: 5000
    });
    const result = await client.callTool(
      { name: "lean_verify", arguments: {} },
      { timeout: 45_000 }
    );
    const observed = z
      .object({ status: z.string(), output: z.string() })
      .parse(result.structuredContent);
    assert.equal(result.isError, false, observed.output);
    assert.deepEqual(observed, {
      status: "passed",
      output:
        "mounted file read\noutside file unavailable\noutside link unavailable\ninside link read\ncopy marker written"
    });
    assert.deepEqual(
      new Set(await readdir(project)),
      new Set([
        "inside-link.txt",
        "outside-link.txt",
        "outside-path.txt",
        inside
      ])
    );
    assert.equal(
      await readFile(path.join(project, inside), "utf-8"),
      "Synthetic mounted file.\n"
    );
    assert.equal(
      await readFile(path.join(project, "outside-path.txt"), "utf-8"),
      `${outside}\n`
    );
    assert.equal(await readlink(path.join(project, "inside-link.txt")), inside);
    assert.equal(
      await readlink(path.join(project, "outside-link.txt")),
      outside
    );
    assert.equal(
      await readFile(outside, "utf-8"),
      "Synthetic host-only file.\n"
    );
    for (const entry of await readdir("/tmp")) {
      assert.ok(
        !(
          entry.startsWith("lean-plugin-") &&
          existsSync(path.join("/tmp", entry, "project", inside))
        ),
        "the verifier removes the staged project copy"
      );
    }
  }
);
