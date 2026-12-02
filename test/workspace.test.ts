import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { withStagedWorkspace } from "../src/workspace.ts";

await test("a staged workspace preserves project files and cleans up when its callback rejects", async (context) => {
  const project = await mkdtemp(path.join(tmpdir(), "lean-workspace-test-"));
  context.after(async () => {
    await rm(project, { recursive: true, force: true });
  });
  await mkdir(path.join(project, ".git"));
  await writeFile(path.join(project, ".git", "config"), "fixture");
  await writeFile(
    path.join(project, "Input.lean"),
    "example : True := trivial\n"
  );
  await symlink("Input.lean", path.join(project, "Link.lean"));
  const controller = new AbortController();
  const reason = new Error("cancel the staged check");
  let stagedCopy = "";
  await assert.rejects(
    withStagedWorkspace(
      { project, source: null },
      controller.signal,
      async ({ copy }) => {
        stagedCopy = copy;
        assert.equal(
          await readlink(path.join(copy, "Link.lean")),
          "Input.lean"
        );
        assert.equal(
          await readFile(path.join(copy, "Link.lean"), "utf-8"),
          "example : True := trivial\n"
        );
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
  assert.equal(
    await readFile(path.join(project, "Input.lean"), "utf-8"),
    "example : True := trivial\n"
  );
});
