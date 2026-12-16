import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import metadata from "../../package.json" with { type: "json" };
import { releaseVersion } from "../../scripts/release-version.ts";
import { runtimePackage, runtimeVersion } from "../../src/lean-version.ts";
import { clients, clientVersion, record, repository } from "./release-state.ts";

export const clientFilename = (name: string) =>
  name === "lean-plugin"
    ? "lean-plugin.tgz"
    : `lean-plugin-${path.basename(name)}.tgz`;

export const inspectClient = (file: string) => {
  const name = clients.find(
    (pkg) => clientFilename(pkg) === path.basename(file)
  );
  assert.ok(name !== undefined);
  const plugin = name === "lean-plugin";
  const mcp = name === metadata.name;
  const manifest = record(
    JSON.parse(
      execFileSync("tar", ["-xOzf", file, "package/package.json"], {
        encoding: "utf-8"
      })
    )
  );
  assert.partialDeepStrictEqual(manifest, {
    name,
    version: clientVersion(name),
    repository: { type: "git", url: `git+${repository}.git` },
    type: "module",
    license: "MIT",
    engines: metadata.engines
  });
  assert.deepEqual(
    manifest.bin,
    mcp
      ? { "lean-mcp": "dist/server.js" }
      : { lean: plugin ? "dist/plugin.js" : "dist/cli.js" }
  );
  for (const key of [
    "scripts",
    "tag",
    "publishConfig",
    "private",
    "os",
    "cpu",
    "libc",
    "optionalDependencies",
    "peerDependencies",
    "bundledDependencies",
    "bundleDependencies",
    "devDependencies"
  ]) {
    assert.equal(manifest[key], undefined, `Unexpected package field ${key}`);
  }
  const dependencies = record(manifest.dependencies);
  const runtime = plugin ? "lean-plugin-runtime" : runtimePackage.name;
  assert.equal(
    dependencies[runtime],
    plugin ? `npm:${runtimePackage.name}@${runtimeVersion}` : runtimeVersion
  );
  const external =
    mcp || plugin ? ["@modelcontextprotocol/server", "zod"] : ["zod"];
  assert.deepEqual(
    Object.keys(dependencies).toSorted(),
    [runtime, ...external].toSorted()
  );
  for (const dependency of external) {
    const spec = dependencies[dependency];
    assert.ok(typeof spec === "string" && /^\^\d+\.\d+\.\d+$/u.test(spec));
  }
  return { name, manifest };
};

if (import.meta.main) {
  const { version, toolsTag } = releaseVersion(
    process.argv[2],
    readFileSync(0, "utf-8")
  );
  const cli = clientVersion("@lean-plugin/cli") === version;
  const mcp = clientVersion("@lean-plugin/mcp") === version;
  const plugin = clientVersion("lean-plugin") === version;
  if (plugin) {
    assert.ok(!cli && !mcp, "Use a separate tag for lean-plugin");
    assert.equal(
      process.env.LEAN_PLUGIN_TRUSTED_PUBLISHER,
      "true",
      "Confirm trusted publishing for lean-plugin first"
    );
  }
  assert.ok(cli || mcp || plugin, "No client version matches the release tag");
  console.log(
    `version=${version}\nlean_tag=${toolsTag}\ncli=${cli}\nmcp=${mcp}\nplugin=${plugin}`
  );
}
