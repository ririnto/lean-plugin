import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import cli from "../apps/cli/package.json" with { type: "json" };
import mcp from "../apps/mcp/package.json" with { type: "json" };
import plugin from "../package.json" with { type: "json" };
import { leanBaseVersion } from "../packages/runtime/src/lean-version.ts";

const preview = (tag: string, previous = "") =>
  execFileSync(
    process.execPath,
    ["scripts/release-version.ts", tag, "--check-order"],
    {
      encoding: "utf-8",
      input: previous,
      stdio: "pipe"
    }
  );

await test("release tags map UTC dates and sequences to npm versions", () => {
  assert.equal(preview("2024.2.29-1"), `${leanBaseVersion}-2024.2.29.1\n`);
  assert.equal(preview("2026.12.1-1"), `${leanBaseVersion}-2026.12.1.1\n`);
  assert.equal(preview("2026.12.14-12"), `${leanBaseVersion}-2026.12.14.12\n`);
  assert.equal(preview("2000.2.29-1"), `${leanBaseVersion}-2000.2.29.1\n`);
  assert.equal(preview("2026.1.2-1"), `${leanBaseVersion}-2026.1.2.1\n`);
  assert.deepEqual(
    JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/release-version.ts", "2026.1.12-12", "--json"],
        { encoding: "utf-8" }
      )
    ),
    {
      version: `${leanBaseVersion}-2026.1.12.12`,
      toolsTag: `lean-${leanBaseVersion}`
    }
  );
});

await test("release order compares UTC days and daily sequences numerically", () => {
  assert.equal(
    preview("2026.9.9-10", "2026.9.9-9\n"),
    `${leanBaseVersion}-2026.9.9.10\n`
  );
  assert.equal(
    preview("2026.10.1-1", "2026.9.9-10\n"),
    `${leanBaseVersion}-2026.10.1.1\n`
  );
  for (const tag of ["2026.9.9-9", "2026.9.9-10", "2026.8.31-100"]) {
    assert.throws(
      () => preview(tag, "2026.9.9-10\n2026.1.1-1\n"),
      /must be newer/u
    );
  }
});

await test("release tags reject invalid dates and sequences", () => {
  for (const tag of [
    "2026.2.29-1",
    "2100.2.29-1",
    "2026.4.31-1",
    "2026.13.1-1",
    "2026.12.01-1",
    "2026.01.2-1",
    "0200.2.29-1",
    "2026.0.1-1",
    "2026.1.0-1",
    "2026.1.2-0",
    "2026.1.2-01",
    "2026.1.2-1.2",
    "v2026.1.2-1",
    "2026.1.2-1\n"
  ]) {
    assert.throws(() => preview(tag), /Expected a .*release tag/u, tag);
  }
});

const plan = (tag: string, input = "", trusted?: string) =>
  execFileSync(process.execPath, [".github/scripts/client-package.ts", tag], {
    input,
    env: { ...process.env, LEAN_PLUGIN_TRUSTED_PUBLISHER: trusted },
    encoding: "utf-8",
    stdio: "pipe"
  });

await test("a tag selects only clients with that release version", () => {
  for (const version of new Set([cli.version, mcp.version])) {
    const tag = version
      .slice(leanBaseVersion.length + 1)
      .replace(/\.(?=\d+$)/u, "-");
    assert.equal(
      plan(tag, "", "true"),
      `version=${version}\nlean_tag=lean-${leanBaseVersion}\ncli=${version === cli.version}\nmcp=${version === mcp.version}\nplugin=${version === plugin.version}\n`
    );
    assert.throws(() => plan(tag, tag), /must be newer/u);
  }
  assert.throws(() => plan("2000.1.1-1"), /No client version matches/u);
});

await test("lean-plugin needs explicit trusted publishing even when the scoped clients share its tag", () => {
  const tag = plugin.version
    .slice(leanBaseVersion.length + 1)
    .replace(/\.(?=\d+$)/u, "-");
  for (const trusted of [undefined, "false", "1"]) {
    assert.throws(() => plan(tag, "", trusted), /Confirm trusted publishing/u);
  }
  assert.equal(
    plan(tag, "", "true"),
    `version=${plugin.version}\nlean_tag=lean-${leanBaseVersion}\ncli=${plugin.version === cli.version}\nmcp=${plugin.version === mcp.version}\nplugin=true\n`
  );
  assert.throws(() => plan(tag, tag, "true"), /must be newer/u);
});
