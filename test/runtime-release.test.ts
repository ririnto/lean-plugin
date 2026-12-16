import assert from "node:assert/strict";
import { test } from "node:test";

import { repository } from "../.github/scripts/release-state.ts";
import {
  checkRun,
  checkRuntimeManifest,
  runtimeState
} from "../.github/scripts/runtime-release.ts";
import {
  leanBaseVersion,
  leanPlatforms,
  runtimeVersion
} from "../src/lean-version.ts";

await test("only successful main builds of the exact revision can supply release artifacts", () => {
  const commit = "c".repeat(40);
  const run = {
    event: "push",
    path: ".github/workflows/check.yaml",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: commit,
    head_repository: { full_name: "ririnto/lean-plugin" }
  };
  checkRun(run, commit);
  for (const change of [
    { event: "pull_request" },
    { path: ".github/workflows/other.yaml" },
    { head_repository: { full_name: "owner/fork" } },
    { head_sha: "b".repeat(40) },
    { head_branch: "test" },
    { conclusion: "failure" },
    { status: "in_progress" }
  ]) {
    assert.throws(() => {
      checkRun({ ...run, ...change }, commit);
    });
  }
});

await test("the runtime package must match its target and contain no hooks or dependency chain", () => {
  for (const target of leanPlatforms) {
    const manifest = {
      name: target.name,
      version: runtimeVersion,
      os: [target.os],
      cpu: [target.cpu],
      ...(target.os === "linux" && { libc: ["glibc"] }),
      license: "SEE LICENSE IN LICENSES",
      repository: { type: "git", url: `git+${repository}.git` }
    };
    checkRuntimeManifest(manifest, target);
    for (const change of [
      { name: "@lean-mcp/lean-mcp" },
      { version: "0.0.1" },
      { os: [] },
      { cpu: [] },
      { libc: ["musl"] },
      { license: "MIT" },
      { repository: undefined },
      { scripts: { postinstall: "exit 0" } },
      { bin: {} },
      { dependencies: {} },
      { optionalDependencies: {} },
      { publishConfig: {} }
    ]) {
      assert.throws(() => {
        checkRuntimeManifest({ ...manifest, ...change }, target);
      });
    }
  }
});

await test("runtime release distinguishes the initial target check, a partial promotion, and a newer release", () => {
  const [target] = leanPlatforms;
  const tag = `lean-${leanBaseVersion}`;
  const stub = { name: target.name, version: "0.0.0-stage", stub: true };
  const start = {
    name: target.name,
    versions: { [stub.version]: stub, "0.0.1": {} },
    "dist-tags": { latest: "0.0.1" }
  };
  assert.deepEqual(runtimeState(start, target), {
    tags: start["dist-tags"],
    exists: false
  });
  for (const change of [
    { stub: false },
    { name: leanPlatforms[1].name },
    { version: "0.0.1" }
  ]) {
    assert.throws(() =>
      runtimeState(
        {
          ...start,
          versions: {
            ...start.versions,
            [stub.version]: { ...stub, ...change }
          }
        },
        target
      )
    );
  }
  for (const key of ["latest", tag, "other"]) {
    assert.throws(() =>
      runtimeState(
        { ...start, "dist-tags": { latest: "0.0.1", [key]: stub.version } },
        target
      )
    );
  }
  for (const latest of ["0.0.1", runtimeVersion]) {
    const tags = { latest, [tag]: runtimeVersion };
    assert.deepEqual(
      runtimeState(
        {
          ...start,
          versions: { ...start.versions, [runtimeVersion]: {} },
          "dist-tags": tags
        },
        target
      ),
      { tags, exists: true }
    );
  }
  for (const previous of [
    "999.0.0-nightly-2026-12-09",
    `${runtimeVersion}.1`,
    "invalid"
  ]) {
    assert.throws(() =>
      runtimeState(
        { ...start, versions: { ...start.versions, [previous]: {} } },
        target
      )
    );
  }
  assert.throws(() =>
    runtimeState({ ...start, "dist-tags": { latest: runtimeVersion } }, target)
  );
  assert.throws(() =>
    runtimeState({ ...start, name: leanPlatforms[1].name }, target)
  );
});
