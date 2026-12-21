import assert from "node:assert/strict";
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  readlink,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { withStagedWorkspace } from "../packages/verification/src/workspace.ts";

await test("a staged workspace preserves project files and cleans up when its callback rejects", async () => {
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-workspace-test-")
  );
  const project = directory.path;
  const source = "example : True := trivial\n";
  const input = path.join(project, "Input.lean");
  await mkdir(path.join(project, ".git"));
  await writeFile(path.join(project, ".git", "config"), "fixture");
  await writeFile(input, source);
  await symlink("Input.lean", path.join(project, "Link.lean"));
  assert.equal(
    await withStagedWorkspace(
      { project, source: "/project/Link.lean" },
      new AbortController().signal,
      () => assert.fail("A linked staged input must not be elaborated.")
    ),
    null
  );
  const controller = new AbortController();
  const reason = new Error("cancel the staged check");
  let stagedCopy = "";
  await assert.rejects(
    withStagedWorkspace(
      { project, source: null },
      controller.signal,
      async ({ copy }) => {
        stagedCopy = copy;
        const link = path.join(copy, "Link.lean");
        assert.equal(await readlink(link), "Input.lean");
        assert.equal(await readFile(link, "utf-8"), source);
        await assert.rejects(readFile(path.join(copy, ".git", "config")), {
          code: "ENOENT"
        });
        await writeFile(path.join(copy, "Input.lean"), "staged content");
        controller.abort(reason);
        controller.signal.throwIfAborted();
      }
    ),
    reason
  );
  await assert.rejects(readFile(path.join(stagedCopy, "Input.lean")), {
    code: "ENOENT"
  });
  assert.equal(await readFile(input, "utf-8"), source);
});
