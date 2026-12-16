import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { runtimeVersion } from "../../src/lean-version.ts";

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

const scope = () => {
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
  const mode = scope();
  const targets = [
    { job: "linux-proof", runner: "ubuntu-22.04", platform: "linux-x64-gnu" },
    { job: "macos-proof", runner: "macos-15", platform: "darwin-arm64" },
    {
      job: "linux-arm64-proof",
      runner: "ubuntu-22.04-arm",
      platform: "linux-arm64-gnu"
    },
    { job: "macos-x64-proof", runner: "macos-15-intel", platform: "darwin-x64" }
  ];
  const selected = { docs: 1, server: 2, runtime: 4, release: 4 };
  console.log(`mode=${mode}`);
  console.log(`matrix=${JSON.stringify(targets.slice(0, selected[mode]))}`);
}
