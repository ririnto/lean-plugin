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
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

const repo = fileURLToPath(new URL("..", import.meta.url));
const bubblewrapSkip = (): string | false => {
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
  const absent =
    probe.error !== undefined &&
    "code" in probe.error &&
    probe.error.code === "ENOENT";
  const namespaceDenied =
    probe.status !== 0 &&
    /creating new namespace|create a new namespace|setting up uid map|operation not permitted/iu.test(
      probe.stderr
    );
  if (!(absent || namespaceDenied)) {
    assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
  }
  return absent
    ? "Bubblewrap is not installed."
    : namespaceDenied &&
        `Bubblewrap cannot start the required namespaces: ${probe.stderr.trim()}`;
};

await test(
  "the installed verifier checks a disposable workspace without exposing the host fixture",
  {
    skip:
      process.platform === "linux"
        ? bubblewrapSkip()
        : "Workspace isolation requires Linux and Bubblewrap.",
    timeout: 60_000
  },
  async (context) => {
    const fixture = await mkdtemp("/tmp/workspace-isolation-");
    context.after(async () => {
      await rm(fixture, { recursive: true, force: true });
    });
    const source = path.join(fixture, "source");
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const inside = `${path.basename(fixture)}.txt`;
    const outside = path.join(fixture, "host-only.txt");
    await Promise.all([
      mkdir(source),
      mkdir(project),
      mkdir(bin, { recursive: true })
    ]);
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
      symlink(
        path.join(repo, "node_modules"),
        path.join(source, "node_modules")
      ),
      writeFile(path.join(fixture, "package.json"), "{}\n"),
      writeFile(outside, "Synthetic host-only file.\n"),
      writeFile(path.join(project, inside), "Synthetic mounted file.\n"),
      writeFile(path.join(project, "outside-path.txt"), `${outside}\n`),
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
printf 'copy marker\\n' > marker.txt
IFS= read -r marker < marker.txt
[ "$marker" = 'copy marker' ] || exit 1
printf 'mounted file read\\noutside file unavailable\\ncopy marker written\\n'
`,
        { mode: 0o700 }
      )
    ]);
    execFileSync("pnpm", ["pack", "--pack-destination", fixture], {
      cwd: source,
      stdio: "pipe"
    });
    const artifact = await readdir(fixture).then(
      (entries) => entries.find((entry) => entry.endsWith(".tgz")) ?? null
    );
    assert.ok(typeof artifact === "string");
    execFileSync(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        path.join(fixture, artifact)
      ],
      { cwd: fixture, stdio: "pipe" }
    );
    const client = new Client({
      name: "lean-workspace-isolation-test",
      version: "0.0.0"
    });
    try {
      await client.connect(
        new StdioClientTransport({
          command: path.join(fixture, "node_modules/.bin/lean-plugin"),
          env: {
            LEAN_PLUGIN_PROJECT: project,
            LEAN_PLUGIN_TOOLCHAIN: toolchain
          }
        })
      );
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
          "mounted file read\noutside file unavailable\ncopy marker written"
      });
      assert.deepEqual(
        await readdir(project).then((entries) => entries.toSorted()),
        ["outside-path.txt", inside].toSorted()
      );
      assert.equal(
        await readFile(path.join(project, inside), "utf-8"),
        "Synthetic mounted file.\n"
      );
      assert.equal(
        await readFile(path.join(project, "outside-path.txt"), "utf-8"),
        `${outside}\n`
      );
      assert.deepEqual(
        await readdir("/tmp").then((entries) =>
          entries.filter(
            (entry) =>
              entry.startsWith("lean-plugin-") &&
              existsSync(path.join("/tmp", entry, "project", inside))
          )
        ),
        [],
        "the verifier removes the staged project copy"
      );
    } finally {
      await client.close();
    }
  }
);
