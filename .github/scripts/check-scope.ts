import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import {
  commonPackages,
  leanPlatforms,
  runtimeVersion
} from "../../src/lean-version.ts";
import { get, registry } from "./release-state.ts";

type CheckMode = "docs" | "server" | "runtime" | "release";

export const checkScope = (files: readonly string[]) => {
  if (files.length > 0 && files.every((file) => file.endsWith(".md"))) {
    return "docs";
  }
  const inputs = new Set([
    "lean-toolchain",
    "src/lean-version.ts",
    "src/runtime-metadata.ts",
    "scripts/build.ts",
    "scripts/stage-workspace.ts",
    "src/lean.ts",
    "src/lake.ts",
    "src/run-native.ts",
    "src/runtime-cache.ts",
    "src/runtime-paths.ts",
    "src/runtime-sandbox.ts",
    "src/runtime.ts",
    "src/tsconfig.runtime.json",
    "scripts/pack-runtime-package.ts",
    "scripts/pack-runtime.ts",
    "scripts/runtime-notices.ts",
    ".github/scripts/install-lean.ts"
  ]);
  return files.some(
    (file) => inputs.has(file) || file.startsWith("packages/runtime")
  )
    ? "runtime"
    : "server";
};

export const resolveCheckMode = async (
  mode: CheckMode,
  readStatus: (endpoint: string) => number | Promise<number> = async (
    endpoint
  ) => {
    const response = await get(endpoint);
    await response.body?.cancel();
    return response.status;
  }
): Promise<CheckMode> => {
  if (mode !== "server") {
    return mode;
  }
  const statuses = await Promise.all(
    [...commonPackages, ...leanPlatforms].map(async ({ name }) => {
      const status = await readStatus(`${registry}/${name}/${runtimeVersion}`);
      assert.ok(
        status === 200 || status === 404,
        `Runtime registry returned ${status} for ${name}@${runtimeVersion}`
      );
      return status;
    })
  );
  if (statuses.every((status) => status === 404)) {
    return "runtime";
  }
  assert.ok(
    statuses.every((status) => status === 200),
    `The runtime publication for ${runtimeVersion} is incomplete.`
  );
  return mode;
};

const scope = (): CheckMode => {
  const { GITHUB_EVENT_NAME, GITHUB_REF, BASE, RUNTIME_VERSION } = process.env;
  if (GITHUB_EVENT_NAME === "workflow_dispatch") {
    assert.equal(GITHUB_REF, "refs/heads/main");
    assert.equal(RUNTIME_VERSION, runtimeVersion);
    return "runtime";
  }
  if (GITHUB_REF?.startsWith("refs/tags/") === true) {
    return "release";
  }
  assert.ok(BASE !== undefined && /^[a-f0-9]{40}$/u.test(BASE));
  return checkScope(
    execFileSync(
      "git",
      ["diff", "--no-renames", "--name-only", "-z", BASE, "HEAD"],
      {
        encoding: "utf-8"
      }
    )
      .split("\0")
      .filter(Boolean)
  );
};

if (import.meta.main) {
  console.log(`mode=${await resolveCheckMode(scope())}`);
}
