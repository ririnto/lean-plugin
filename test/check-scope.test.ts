import assert from "node:assert/strict";
import { test } from "node:test";

import { checkScope } from "../.github/scripts/check-scope.ts";

await test("only runtime inputs require all native platform builds", () => {
  assert.equal(checkScope(["README.md", "docs/macos.md"]), "docs");
  assert.equal(checkScope(["src/server.ts", "README.md"]), "server");
  assert.equal(checkScope(["assets/verification.html"]), "server");
  assert.equal(checkScope(["package.json", "src/mcp-tools.ts"]), "server");
  assert.equal(checkScope(["lean-toolchain", "src/server.ts"]), "runtime");
  assert.equal(checkScope(["src/lean-version.ts"]), "runtime");
  assert.equal(checkScope(["scripts/pack-runtime.ts"]), "runtime");
  assert.equal(checkScope(["scripts/runtime-notices.ts"]), "runtime");
  assert.equal(checkScope(["src/runtime.ts"]), "runtime");
  assert.equal(checkScope(["src/runtime-cache.ts"]), "runtime");
  assert.equal(checkScope(["scripts/pack-runtime-package.ts"]), "runtime");
  assert.equal(checkScope(["src/cli.ts"]), "server");
  assert.equal(checkScope(["apps/cli/package.json"]), "server");
  assert.equal(checkScope(["apps/mcp/package.json"]), "server");
  assert.equal(checkScope(["packages/runtime.part2/package.json"]), "runtime");
});
