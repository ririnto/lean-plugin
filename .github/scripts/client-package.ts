import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import metadata from "../../package.json" with { type: "json" };
import { releaseVersion } from "../../scripts/release-version.ts";
import { runtimePackage, runtimeVersion } from "../../src/lean-version.ts";
import { clients, clientVersion, record, repository } from "./release-state.ts";

export const clientFilename = (name: string) =>
  `lean-plugin-${path.basename(name)}.tgz`;

export const inspectClient = (file: string) => {
  const name = clients.find(
    (pkg) => clientFilename(pkg) === path.basename(file)
  );
  assert.ok(name !== undefined);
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
    mcp ? { "lean-mcp": "dist/server.js" } : { lean: "dist/cli.js" }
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
  assert.equal(dependencies[runtimePackage.name], runtimeVersion);
  const external = mcp ? ["@modelcontextprotocol/server", "zod"] : ["zod"];
  assert.deepEqual(
    Object.keys(dependencies).toSorted(),
    [runtimePackage.name, ...external].toSorted()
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
  assert.ok(cli || mcp, "No client version matches the release tag");
  console.log(
    `version=${version}\nlean_tag=${toolsTag}\ncli=${cli}\nmcp=${mcp}`
  );
}
