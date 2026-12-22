import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import {
  commonPackages,
  leanPlatforms,
  runtimeVersion
} from "../../packages/runtime/src/lean-version.ts";
import { get, registry } from "./release-state.ts";

type CheckMode =
  | "docs"
  | "validation"
  | "docs-validation"
  | "server"
  | "runtime"
  | "release";

const contributorFiles = new Set([
  ".husky/pre-commit",
  ".husky/pre-push",
  ".markdownlint-cli2.jsonc",
  "oxfmt.config.ts",
  "oxlint.config.ts",
  "test/check-scope.test.ts"
]);
const isDocumentation = (file: string) => file.endsWith(".md");

export const checkScope = (files: readonly string[]) => {
  if (files.length === 0) {
    return "server";
  }
  if (files.every(isDocumentation)) {
    return "docs";
  }
  if (
    files.every((file) => isDocumentation(file) || contributorFiles.has(file))
  ) {
    return files.some(isDocumentation) ? "docs-validation" : "validation";
  }
  const inputs = new Set([
    "bun.lock",
    "lean-toolchain",
    "package.json",
    "tsconfig.json",
    "scripts/build.ts",
    "scripts/stage-workspace.ts",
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
  if (
    BASE === undefined ||
    !/^[a-f0-9]{40}$/u.test(BASE) ||
    BASE === "0".repeat(40)
  ) {
    return "runtime";
  }
  const diff = spawnSync(
    "git",
    ["diff", "--no-renames", "--name-only", "-z", BASE, "HEAD", "--"],
    { encoding: "utf-8" }
  );
  if (diff.status !== 0) {
    console.warn(
      "Could not compare the base with HEAD. Running full runtime verification."
    );
    return "runtime";
  }
  return checkScope(diff.stdout.split("\0").filter(Boolean));
};

if (import.meta.main) {
  console.log(`mode=${await resolveCheckMode(scope())}`);
}
