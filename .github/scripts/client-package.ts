import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  runtimeAlias,
  runtimeDependencies
} from "../../packages/runtime/src/lean-version.ts";
import { releaseVersion } from "../../scripts/release-version.ts";
import {
  clientManifest,
  clients,
  clientVersion,
  record,
  repository
} from "./release-state.ts";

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
  const mcp = name === "@lean-plugin/mcp";
  const metadata = clientManifest(name);
  const manifest = record(
    JSON.parse(
      execFileSync("tar", ["-xOzf", file, "package/package.json"], {
        encoding: "utf-8"
      })
    )
  );
  assert.partialDeepStrictEqual(manifest, {
    name,
    version: metadata.version,
    repository: { type: "git", url: `git+${repository}.git` },
    type: "module",
    license: "MIT",
    engines: metadata.engines
  });
  assert.deepEqual(manifest.bin, metadata.bin);
  assert.deepEqual(
    manifest.exports,
    "exports" in metadata ? metadata.exports : undefined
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
    "bundledDependencies",
    "bundleDependencies",
    "devDependencies",
    "workspaces",
    "catalog",
    "catalogs",
    "packageManager"
  ]) {
    assert.equal(manifest[key], undefined, `Unexpected package field ${key}`);
  }
  assert.deepEqual(
    manifest.peerDependencies,
    "peerDependencies" in metadata ? metadata.peerDependencies : undefined
  );
  assert.deepEqual(
    manifest.peerDependenciesMeta,
    "peerDependenciesMeta" in metadata
      ? metadata.peerDependenciesMeta
      : undefined
  );
  const dependencies = record(manifest.dependencies);
  if (plugin) {
    assert.deepEqual(dependencies, {
      "@lean-plugin/cli": clientVersion("@lean-plugin/cli"),
      "@lean-plugin/mcp": clientVersion("@lean-plugin/mcp")
    });
    assert.deepEqual(manifest.files, ["dist/commands/"]);
    assert.deepEqual(
      execFileSync("tar", ["-tzf", file], { encoding: "utf-8" })
        .trim()
        .split("\n")
        .toSorted(),
      [
        "package/LICENSE",
        "package/README.md",
        "package/package.json",
        ...new Set(Object.values(metadata.bin).map((bin) => `package/${bin}`))
      ].toSorted()
    );
  } else {
    assert.partialDeepStrictEqual(dependencies, runtimeDependencies);
    const external = mcp ? ["@modelcontextprotocol/server", "zod"] : ["zod"];
    assert.deepEqual(
      Object.keys(dependencies).toSorted(),
      [runtimeAlias, ...external].toSorted()
    );
    for (const dependency of external) {
      const spec = dependencies[dependency];
      assert.ok(typeof spec === "string" && /^\^\d+\.\d+\.\d+$/u.test(spec));
    }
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
