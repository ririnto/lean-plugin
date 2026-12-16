import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash, X509Certificate } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { releaseVersion } from "../../scripts/release-version.ts";
import { runtimeDependencies } from "../../src/lean-version.ts";
import {
  checkArtifacts,
  checkProvenance,
  checkRegistry,
  get,
  name,
  record,
  registry,
  repository,
  submissionAttempt,
  waitFor
} from "./release-state.ts";

const {
  GITHUB_OUTPUT,
  GITHUB_REF_NAME: tag = "",
  GITHUB_RUN_ATTEMPT,
  GITHUB_RUN_ID = "",
  GITHUB_SHA = "",
  SUBMIT_ATTEMPT = "",
  SUBMIT_STEP = "",
  TARBALL
} = process.env;
const { version, toolsTag } = releaseVersion(tag);
const url = `${registry}/${name}`;
const tarball = `${url}/-/lean-mcp-${version}.tgz`;
assert.equal(process.env.GITHUB_REF, `refs/tags/${tag}`);
assert.equal(process.env.VERSION, version);
assert.equal(process.env.LEAN_TAG, toolsTag);
assert.equal(TARBALL, "lean-mcp-lean-mcp.tgz");
const bytes = readFileSync(TARBALL);
const integrity = `sha512-${hash("sha512", bytes, "base64")}`;
const manifest = record(
  JSON.parse(
    execFileSync("tar", ["-xOzf", TARBALL, "package/package.json"], {
      encoding: "utf-8"
    })
  )
);
assert.partialDeepStrictEqual(manifest, {
  name,
  version,
  repository: { type: "git", url: `git+${repository}.git` },
  license: "MIT",
  type: "module"
});
assert.deepEqual(manifest.bin, { "lean-mcp": "dist/server.js" });
assert.deepEqual(manifest.optionalDependencies, runtimeDependencies);
const excludedFields = [
  "publishConfig",
  "tag",
  "os",
  "cpu",
  "libc",
  "private",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies"
];
for (const key of excludedFields) {
  assert.equal(manifest[key], undefined, `Unexpected package field ${key}`);
}
const dependencies = record(manifest.dependencies);
assert.deepEqual(Object.keys(dependencies).toSorted(), [
  "@modelcontextprotocol/server",
  "zod"
]);
for (const spec of Object.values(dependencies)) {
  assert.ok(typeof spec === "string" && /^\^\d+\.\d+\.\d+$/u.test(spec));
}

const readTags = async () => {
  const response = await get(
    `${registry}/-/package/@lean-mcp%2flean-mcp/dist-tags`
  );
  assert.equal(response.status, 200);
  const tags = record(await response.json());
  assert.equal(typeof tags.latest, "string");
  return tags;
};

const registryState = async (fresh = false) =>
  await waitFor(
    "matching registry metadata",
    async () => {
      const response = await get(`${registry}/@lean-mcp%2flean-mcp`);
      assert.equal(response.status, 200);
      const metadata = record(await response.json());
      const tags = await readTags();
      if (!fresh && !isDeepStrictEqual(metadata["dist-tags"], tags)) {
        return false;
      }
      return checkRegistry(tag, metadata, tags, fresh ? undefined : integrity);
    },
    30
  );

const plan = async () => {
  const current = Number(GITHUB_RUN_ATTEMPT);
  const attempt = submissionAttempt(
    JSON.parse(readFileSync(0, "utf-8")),
    SUBMIT_STEP,
    current
  );
  if (attempt === current) {
    const previous = await registryState(true);
    const exact = await get(`${url}/${version}`);
    assert.equal(exact.status, 404, "Expected an unpublished version");
    assert.equal(await exact.json(), `version not found: ${version}`);
    console.log(`previous=${JSON.stringify(previous)}`);
  }
  console.log(`attempt=${attempt}`);
};

const verify = async () => {
  assert.ok(SUBMIT_ATTEMPT && GITHUB_RUN_ID && GITHUB_SHA);
  const previous =
    GITHUB_RUN_ATTEMPT === SUBMIT_ATTEMPT
      ? record(JSON.parse(process.env.PREVIOUS_TAGS ?? ""))
      : undefined;
  await waitFor(`${name}@${version}`, async () => {
    const exact = await get(`${url}/${version}`);
    if (exact.status === 404) {
      return false;
    }
    assert.equal(exact.status, 200);
    const published = record(await exact.json());
    assert.partialDeepStrictEqual(published, {
      name,
      version,
      type: manifest.type,
      license: manifest.license,
      repository: manifest.repository,
      dist: { tarball, integrity, shasum: hash("sha1", bytes) }
    });
    for (const key of excludedFields) {
      assert.equal(
        published[key],
        undefined,
        `Unexpected registry field ${key}`
      );
    }
    assert.deepEqual(published.dependencies, manifest.dependencies);
    assert.deepEqual(published.optionalDependencies, runtimeDependencies);
    assert.deepEqual(published.bin, manifest.bin);
    assert.deepEqual(published.engines, manifest.engines);
    const { attestations } = record(published.dist);
    const tags = await readTags();
    if (tags[toolsTag] !== version) {
      if (previous !== undefined) {
        assert.deepEqual(tags, previous, "Unexpected concurrent tag change");
      }
      return false;
    }
    if (attestations === undefined) {
      return false;
    }
    return await checkArtifacts(version, attestations, tarball, bytes);
  });
  const aliases = await registryState();
  if (previous !== undefined) {
    assert.deepEqual(aliases, { ...previous, [toolsTag]: version });
  }
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-release-")
  );
  writeFileSync(path.join(directory.path, "package.json"), "{}");
  execFileSync(
    "npm",
    [
      "install",
      `${name}@${version}`,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--registry=${registry}`
    ],
    { cwd: directory.path, stdio: "inherit" }
  );
  const certificate = checkProvenance(
    JSON.parse(
      execFileSync(
        "npm",
        [
          "audit",
          "signatures",
          "--include-attestations",
          "--json",
          `--registry=${registry}`
        ],
        { cwd: directory.path, encoding: "utf-8", maxBuffer: 16_777_216 }
      )
    ),
    tag,
    hash("sha512", bytes),
    GITHUB_SHA,
    GITHUB_RUN_ID,
    SUBMIT_ATTEMPT
  );
  assert.equal(
    new X509Certificate(certificate).subjectAltName,
    `URI:${repository}/.github/workflows/publish.yaml@refs/tags/${tag}`
  );
  assert.ok(GITHUB_OUTPUT !== undefined);
  appendFileSync(GITHUB_OUTPUT, `tags=${JSON.stringify(aliases)}\n`);
  console.log(`Verified ${name}@${version} ${integrity} from ${GITHUB_SHA}`);
};

const confirmAlias = async (alias: string, tags: Record<string, unknown>) => {
  await waitFor(
    alias,
    async () => {
      const current = await readTags();
      if (!isDeepStrictEqual(current, { ...tags, [alias]: version })) {
        assert.deepEqual(current, tags, "Unexpected concurrent tag change");
        return false;
      }
      const response = await get(`${url}/${alias}`);
      if (response.status === 404) {
        return false;
      }
      assert.equal(response.status, 200);
      const published = record(await response.json());
      if (published.version !== version) {
        if (tags[alias] !== version) {
          assert.equal(published.version, tags[alias]);
        }
        return false;
      }
      assert.partialDeepStrictEqual(published, { name, dist: { integrity } });
      return true;
    },
    30
  );
  console.log(`Confirmed ${alias} → ${name}@${version}`);
};

switch (process.argv[2]) {
  case "plan": {
    await plan();
    break;
  }
  case "verify": {
    await verify();
    break;
  }
  case "promote": {
    const tags = record(JSON.parse(process.env.VERIFIED_TAGS ?? ""));
    assert.deepEqual(await registryState(), tags);
    await confirmAlias(toolsTag, tags);
    if (tags.latest !== version) {
      assert.deepEqual(await registryState(), tags);
      execFileSync(
        "npm",
        [
          "dist-tag",
          "add",
          `${name}@${version}`,
          "latest",
          `--registry=${registry}`,
          "--fetch-retries=0"
        ],
        { stdio: "inherit" }
      );
    }
    await confirmAlias("latest", tags);
    assert.deepEqual(await registryState(), { ...tags, latest: version });
    break;
  }
  default: {
    throw new Error("Expected plan, verify or promote");
  }
}
