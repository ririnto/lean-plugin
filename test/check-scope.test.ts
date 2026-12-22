import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkScope,
  resolveCheckMode
} from "../.github/scripts/check-scope.ts";
import { runtimeVersion } from "../packages/runtime/src/lean-version.ts";

await test("only runtime inputs require all native platform builds", () => {
  assert.equal(checkScope(["README.md", "docs/macos.md"]), "docs");
  assert.equal(checkScope(["apps/mcp/src/server.ts", "README.md"]), "server");
  assert.equal(checkScope(["assets/verification.html"]), "server");
  assert.equal(
    checkScope(["lean-toolchain", "apps/mcp/src/server.ts"]),
    "runtime"
  );
  assert.equal(checkScope(["packages/runtime/src/lean-version.ts"]), "runtime");
  assert.equal(checkScope(["scripts/pack-runtime.ts"]), "runtime");
  assert.equal(checkScope(["scripts/runtime-notices.ts"]), "runtime");
  assert.equal(checkScope(["packages/runtime/src/runtime.ts"]), "runtime");
  assert.equal(
    checkScope(["packages/runtime/src/runtime-cache.ts"]),
    "runtime"
  );
  assert.equal(checkScope(["scripts/pack-runtime-package.ts"]), "runtime");
  assert.equal(checkScope(["apps/cli/src/cli.ts"]), "server");
  assert.equal(checkScope(["apps/cli/package.json"]), "server");
  assert.equal(checkScope(["apps/mcp/package.json"]), "server");
  assert.equal(checkScope(["packages/verification/src/verifier.ts"]), "server");
  assert.equal(checkScope(["packages/runtime.part2/package.json"]), "runtime");
});

await test("limits contributor validation to known files", () => {
  assert.equal(checkScope(["README.md", ".husky/pre-push"]), "docs-validation");
  for (const file of [
    "bun.lock",
    "lean-toolchain",
    "package.json",
    "tsconfig.json"
  ]) {
    assert.equal(
      checkScope(["README.md", ".husky/pre-push", file]),
      "runtime",
      file
    );
  }
  assert.equal(
    checkScope([
      ".husky/pre-commit",
      ".husky/pre-push",
      ".markdownlint-cli2.jsonc",
      "oxfmt.config.ts",
      "oxlint.config.ts",
      "test/check-scope.test.ts"
    ]),
    "validation"
  );
  for (const file of [
    ".github/scripts/check-scope.ts",
    ".github/workflows/check.yaml",
    "scripts/pack-main.ts"
  ]) {
    assert.equal(checkScope([".husky/pre-push", file]), "server", file);
  }
});

await test("selects from Git changes and uses runtime proofs when the base cannot be compared", async () => {
  await using repo = await mkdtempDisposable(
    path.join(tmpdir(), "lean-scope-")
  );
  const selector = fileURLToPath(
    new URL("../.github/scripts/check-scope.ts", import.meta.url)
  );
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Scope test",
        "-c",
        "user.email=scope@example.com",
        ...args
      ],
      { cwd: repo.path, encoding: "utf-8" }
    );
  const commit = (message: string) => {
    git("add", "--all");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD").trim();
  };
  const mode = (
    base: string | undefined,
    event = "pull_request",
    ref = "refs/heads/main"
  ) =>
    execFileSync(process.execPath, [selector], {
      cwd: repo.path,
      encoding: "utf-8",
      env: {
        ...process.env,
        BASE: base,
        GITHUB_EVENT_NAME: event,
        GITHUB_REF: ref,
        RUNTIME_VERSION: runtimeVersion
      },
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();

  git("init", "--quiet");
  await mkdir(path.join(repo.path, "scripts"));
  await writeFile(path.join(repo.path, "lean-toolchain"), "pinned runtime\n");
  await writeFile(path.join(repo.path, "scripts/build.ts"), "build script\n");
  const initial = commit("Add runtime inputs");
  await writeFile(
    path.join(repo.path, "guide with spaces.md"),
    "Documentation\n"
  );
  const docs = commit("Add a guide");
  assert.equal(mode(initial), "mode=docs");
  await writeFile(
    path.join(repo.path, "oxlint.config.ts"),
    "Lint configuration\n"
  );
  const validation = commit("Add contributor configuration");
  assert.equal(mode(docs, "push"), "mode=validation");
  assert.equal(mode(initial), "mode=docs-validation");
  git("mv", "lean-toolchain", "toolchain.md");
  const renamed = commit("Rename a runtime input to a document");
  assert.equal(mode(validation), "mode=runtime");
  assert.equal(mode(initial), "mode=runtime");
  git("rm", "--quiet", "scripts/build.ts");
  commit("Delete a runtime build input");
  assert.equal(mode(renamed, "push"), "mode=runtime");

  for (const event of ["pull_request", "push"]) {
    assert.equal(mode(undefined, event), "mode=runtime");
    assert.equal(mode("0".repeat(40), event), "mode=runtime");
    assert.equal(mode("1".repeat(40), event), "mode=runtime");
  }
  assert.equal(mode(undefined, "workflow_dispatch"), "mode=runtime");
  assert.equal(mode(undefined, "push", "refs/tags/v1"), "mode=release");
});

await test("uses upstream runtime proofs only before any pinned packages are published", async () => {
  const endpoints: string[] = [];
  assert.equal(
    await resolveCheckMode("server", (endpoint) => {
      endpoints.push(endpoint);
      return 404;
    }),
    "runtime"
  );
  assert.equal(new Set(endpoints).size, 7);
  assert.equal(await resolveCheckMode("server", () => 200), "server");
  await assert.rejects(
    resolveCheckMode("server", (endpoint) =>
      endpoint.includes("runtime.part1") ? 404 : 200
    ),
    /incomplete/u
  );
  await assert.rejects(
    resolveCheckMode("server", () => 503),
    /503/u
  );
  await Promise.all(
    (
      ["docs", "validation", "docs-validation", "runtime", "release"] as const
    ).map(async (mode) => {
      assert.equal(
        await resolveCheckMode(mode, () => {
          assert.fail("An explicit mode should not query the registry");
        }),
        mode
      );
    })
  );
});
