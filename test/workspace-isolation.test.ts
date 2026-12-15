import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  readdir,
  readFile,
  readlink,
  symlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import { finishAll } from "./support/install.ts";
import { checkTool } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { prepareInstalledProject, writeToolchain } from "./support/staging.ts";

await test(
  "the installed verifier checks a disposable workspace without exposing the host fixture",
  {
    skip: sandboxSkip(15_000),
    timeout: 60_000
  },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const contents = "Synthetic mounted file.\n";
    const fixture = await prepareInstalledProject(
      cleanup,
      "/tmp/workspace-isolation-",
      {}
    );
    const { root, project } = fixture;
    const outside = path.join(root, "host-only.txt");
    const inside = `${path.basename(root)}.txt`;
    const rows = [
      ["file", path.join(project, inside), contents],
      ["file", path.join(project, "outside-path.txt"), `${outside}\n`],
      ["file", outside, "Synthetic host-only file.\n"],
      ["link", path.join(project, "inside-link.txt"), inside],
      ["link", path.join(project, "outside-link.txt"), outside]
    ] as const;
    await finishAll(
      rows.map(async ([kind, file, value]) => {
        await (kind === "link" ? symlink(value, file) : writeFile(file, value));
      })
    );
    const toolchain = await writeToolchain(
      path.join(root, "toolchain"),
      `#!/bin/sh
set -eu
[ "$#" -eq 1 ] && [ "$1" = check ] || exit 1
IFS= read -r mounted < '${inside}'
[ "$mounted" = 'Synthetic mounted file.' ] || exit 1
IFS= read -r outside_path < outside-path.txt
if (: < "$outside_path") 2>outside-error.txt; then exit 1; fi
[ -L outside-link.txt ] && [ -L inside-link.txt ] || exit 1
if (: < outside-link.txt) 2>outside-link-error.txt; then exit 1; fi
IFS= read -r linked < inside-link.txt
[ "$linked" = 'Synthetic mounted file.' ] || exit 1
printf 'copy marker\\n' > marker.txt
IFS= read -r marker < marker.txt
[ "$marker" = 'copy marker' ] || exit 1
printf 'mounted file read\\noutside file unavailable\\noutside link unavailable\\ninside link read\\ncopy marker written\\n'
`
    );
    const { client } = await fixture.start(cleanup, toolchain, {
      name: "lean-workspace-isolation-test",
      version: "0.0.0",
      waitFor: "close",
      cleanExit: true
    });
    assert.deepEqual(await checkTool(client, undefined, 45_000), {
      project,
      status: "passed",
      output:
        "mounted file read\noutside file unavailable\noutside link unavailable\ninside link read\ncopy marker written"
    });
    const entries = await readdir(project);
    const expected = rows
      .filter(([, file]) => file !== outside)
      .map(([, file]) => path.basename(file));
    assert.deepEqual(
      entries.toSorted(),
      [...expected, "lakefile.toml"].toSorted()
    );
    await finishAll(
      rows.map(async ([kind, file, value]) => {
        const observed =
          kind === "link"
            ? await readlink(file)
            : await readFile(file, "utf-8");
        assert.equal(observed, value);
      })
    );
    const temporary = await readdir("/tmp");
    assert.ok(
      !temporary.some(
        (entry) =>
          entry.startsWith("lean-plugin-") &&
          existsSync(path.join("/tmp", entry, "project", inside))
      ),
      "the verifier removes the staged project copy"
    );
  }
);
