import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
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
import { test } from "node:test";

import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

import { installPackage } from "./support/install.ts";
import { connectSpawnedClient } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";

await test(
  "the installed verifier checks a disposable workspace without exposing the host fixture",
  {
    skip: sandboxSkip(15_000),
    timeout: 60_000
  },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const fixture = await mkdtemp("/tmp/workspace-isolation-");
    cleanup.defer(async () => {
      await rm(fixture, { recursive: true, force: true });
    });
    const project = path.join(fixture, "project");
    const toolchain = path.join(fixture, "toolchain");
    const bin = path.join(toolchain, "bin");
    const inside = `${path.basename(fixture)}.txt`;
    const outside = path.join(fixture, "host-only.txt");
    await mkdir(project);
    await mkdir(bin, { recursive: true });
    const preparationErrors: unknown[] = [];
    for (const result of await Promise.allSettled([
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
    await installPackage(fixture, 15_000);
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
    const { client } = await connectSpawnedClient(cleanup, child, {
      name: "lean-workspace-isolation-test",
      version: "0.0.0",
      waitFor: "close",
      cleanExit: true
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
