import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkScope,
  resolveCheckMode
} from "../.github/scripts/check-scope.ts";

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
    (["docs", "runtime", "release"] as const).map(async (mode) => {
      assert.equal(
        await resolveCheckMode(mode, () => {
          assert.fail("An explicit mode should not query the registry");
        }),
        mode
      );
    })
  );
});
