import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  cp,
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
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const bubblewrapSkip = (): string | false => {
  if (process.platform !== "linux") {
    return "Concurrent Lean checks require Linux and Bubblewrap.";
  }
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
  const unavailable =
    (probe.error !== undefined &&
      "code" in probe.error &&
      probe.error.code === "ENOENT") ||
    (probe.status !== 0 &&
      /creating new namespace|create a new namespace|setting up uid map|operation not permitted/iu.test(
        probe.stderr
      ));
  if (!unavailable || process.env.GITHUB_ACTIONS === "true") {
    assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
  }
  return (
    unavailable &&
    `Bubblewrap cannot start: ${probe.error?.message ?? probe.stderr.trim()}`
  );
};

const stagedCopies = async (marker: string) =>
  await readdir("/tmp", { withFileTypes: true }).then((entries) =>
    entries
      .filter(
        (entry) => entry.isDirectory() && entry.name.startsWith("lean-plugin-")
      )
      .map((entry) => path.join("/tmp", entry.name))
      .filter((directory) =>
        existsSync(path.join(directory, "project", marker))
      )
  );

const waitForPendingCopies = async (
  marker: string,
  deadline: number
): Promise<string[]> => {
  let pending = await stagedCopies(marker).then((copies) =>
    copies.filter((copy) => existsSync(path.join(copy, "project", "pending")))
  );
  if (pending.length < 2 && performance.now() < deadline) {
    await delay(25);
    pending = await waitForPendingCopies(marker, deadline);
  }
  return pending;
};

await test(
  "the installed verifier keeps overlapping requests and staged copies separate",
  { skip: bubblewrapSkip(), timeout: 90_000 },
  async (context) => {
    const fixture = await mkdtemp("/tmp/concurrent-checks-");
    context.after(async () => {
      await rm(fixture, { recursive: true, force: true });
    });
    const source = path.join(fixture, "source");
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const marker = `${path.basename(fixture)}.txt`;
    const firstFile = "First.lean";
    const secondFile = "Second.lean";
    const firstText = "def first := 1\n";
    const secondText = "def second := 2\n";
    const files = [
      [firstFile, firstText],
      [secondFile, secondText],
      [marker, "Concurrent checks fixture.\n"]
    ] as const;
    await Promise.all([
      mkdir(source),
      mkdir(project),
      mkdir(bin, { recursive: true })
    ]);
    const repo = fileURLToPath(new URL("..", import.meta.url));
    await Promise.all([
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
      ...files.map(async ([file, text]) => {
        await writeFile(path.join(project, file), text);
      }),
      symlink(
        path.join(repo, "node_modules"),
        path.join(source, "node_modules")
      ),
      writeFile(path.join(fixture, "package.json"), "{}\n"),
      writeFile(
        path.join(bin, "lean"),
        "#!/bin/sh\nprintf 'Lean (version 4.36.0, concurrent checks fixture)\\n'\n",
        { mode: 0o700 }
      ),
      writeFile(
        path.join(bin, "lake"),
        `#!/bin/sh
set -eu
[ "$#" -eq 2 ] && [ "$1" = lean ] || exit 1
case "$2" in
  /project/${firstFile}|/project/${secondFile}) ;;
  *) exit 1 ;;
esac
printf '%s' "$2" > pending.tmp
mv pending.tmp pending
remaining=200
while [ ! -f release ] && [ "$remaining" -gt 0 ]; do
  sleep 0.1
  remaining=$((remaining - 1))
done
if [ -f release ]; then
  cat "$2"
else
  printf 'The test did not release %s\\n' "$2"
  exit 1
fi
`,
        { mode: 0o700 }
      )
    ]);
    const artifact = path.join(fixture, "lean-plugin.tgz");
    execFileSync("pnpm", ["pack", "--out", artifact], {
      cwd: source,
      stdio: "pipe",
      timeout: 30_000
    });
    execFileSync(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", artifact],
      { cwd: fixture, stdio: "pipe", timeout: 30_000 }
    );
    const client = new Client({
      name: "lean-concurrent-checks-test",
      version: "1.0.0"
    });
    const transport = new StdioClientTransport({
      command: path.join(fixture, "node_modules/.bin/lean-plugin"),
      env: {
        LEAN_PLUGIN_PROJECT: project,
        LEAN_PLUGIN_TOOLCHAIN: toolchain
      }
    });
    const childClosed = Promise.withResolvers<null>();
    Object.assign(client, {
      onclose: () => {
        childClosed.resolve(null);
      }
    });
    try {
      await client.connect(transport);
      const completed = new Set<string>();
      const check = async (file: string) => {
        try {
          return await client.callTool(
            { name: "lean_diagnostics", arguments: { file } },
            { timeout: 55_000 }
          );
        } finally {
          completed.add(file);
        }
      };
      const first = check(firstFile);
      const second = check(secondFile);
      const settled = Promise.allSettled([first, second]);
      try {
        const copies = await waitForPendingCopies(
          marker,
          performance.now() + 12_000
        );
        assert.equal(
          copies.length,
          2,
          "each pending request needs its own stage"
        );
        const stageByInput = new Map(
          await Promise.all(
            copies.map(
              async (copy) =>
                [
                  await readFile(
                    path.join(copy, "project", "pending"),
                    "utf-8"
                  ),
                  copy
                ] as const
            )
          )
        );
        const firstStage = stageByInput.get(`/project/${firstFile}`) ?? null;
        const secondStage = stageByInput.get(`/project/${secondFile}`) ?? null;
        assert.ok(firstStage !== null && secondStage !== null);
        assert.equal(completed.size, 0);
        assert.deepEqual(
          await client
            .listTools({}, { timeout: 5000 })
            .then((result) => result.tools.map(({ name }) => name).toSorted()),
          ["lean_diagnostics", "lean_open_verification", "lean_verify"]
        );
        assert.equal(
          completed.size,
          0,
          "control responds while both checks wait"
        );
        await writeFile(path.join(secondStage, "project", "release"), "");
        const secondResult = await second;
        assert.equal(secondResult.isError, false);
        assert.deepEqual(secondResult.structuredContent, {
          status: "passed",
          output: secondText.trimEnd()
        });
        assert.ok(!completed.has(firstFile), "the first check still waits");
        assert.ok(
          !existsSync(secondStage),
          "the completed second stage is removed"
        );
        await writeFile(path.join(firstStage, "project", "release"), "");
        const firstResult = await first;
        assert.equal(firstResult.isError, false);
        assert.deepEqual(firstResult.structuredContent, {
          status: "passed",
          output: firstText.trimEnd()
        });
        assert.ok(
          !existsSync(firstStage),
          "the completed first stage is removed"
        );
        assert.deepEqual(await stagedCopies(marker), []);
        assert.deepEqual(
          await readdir(project).then((entries) => entries.toSorted()),
          [firstFile, secondFile, marker].toSorted()
        );
        await Promise.all(
          files.map(async ([file, text]) => {
            assert.equal(
              await readFile(path.join(project, file), "utf-8"),
              text
            );
          })
        );
      } finally {
        await settled;
      }
    } finally {
      const childWasRunning = transport.pid !== null;
      const closeDeadline = new AbortController();
      try {
        await client.close();
        if (childWasRunning) {
          await Promise.race([
            childClosed.promise,
            delay(5000, null, { signal: closeDeadline.signal }).then(() => {
              throw new Error("The installed server did not emit close.");
            })
          ]);
        }
      } finally {
        closeDeadline.abort();
        delete client.onclose;
      }
    }
  }
);
