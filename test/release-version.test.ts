import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { leanBaseVersion } from "../src/lean-version.ts";

const preview = (tag: string, ...args: string[]) =>
  execFileSync(process.execPath, ["scripts/release-version.ts", tag, ...args], {
    encoding: "utf-8",
    stdio: "pipe"
  });

await test("release tags map UTC dates and sequences to npm versions", () => {
  assert.equal(preview("2024.02.29-1"), `${leanBaseVersion}-2024.2.29.1\n`);
  assert.deepEqual(JSON.parse(preview("2026.01.02-12", "--json")), {
    version: `${leanBaseVersion}-2026.1.2.12`,
    toolsTag: `lean-${leanBaseVersion}`
  });
});

await test("release tags reject invalid dates and sequences", () => {
  for (const tag of [
    "2026.02.29-1",
    "2026.04.31-1",
    "2026.1.02-1",
    "2026.01.02-0",
    "2026.01.02-01",
    "2026.01.02-1.2",
    "v2026.01.02-1"
  ]) {
    assert.throws(() => preview(tag), /Expected a .*release tag/u, tag);
  }
});
