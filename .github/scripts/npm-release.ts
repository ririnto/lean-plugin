import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { releaseVersion } from "../../scripts/release-version.ts";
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
const holding = `holding-${version}`;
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
assert.equal(manifest.publishConfig, undefined);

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
    await registryState(true);
    const exact = await get(`${url}/${version}`);
    assert.equal(exact.status, 404, "Expected an unpublished version");
    assert.equal(await exact.json(), `version not found: ${version}`);
  }
  console.log(`attempt=${attempt}`);
};

const verify = async () => {
  assert.ok(SUBMIT_ATTEMPT && GITHUB_RUN_ID && GITHUB_SHA);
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
    assert.deepEqual(published.dependencies, manifest.dependencies);
    assert.deepEqual(published.bin, manifest.bin);
    assert.deepEqual(published.engines, manifest.engines);
    const { attestations } = record(published.dist);
    if (attestations === undefined) {
      return false;
    }
    const tags = await readTags();
    if (!Object.hasOwn(tags, holding) && tags.latest !== version) {
      return false;
    }
    return await checkArtifacts(version, attestations, tarball, bytes);
  });
  const aliases = await registryState();
  if (GITHUB_RUN_ATTEMPT === SUBMIT_ATTEMPT) {
    assert.notEqual(aliases[toolsTag], version);
    assert.notEqual(aliases.latest, version);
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
  checkProvenance(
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
  assert.ok(GITHUB_OUTPUT !== undefined);
  appendFileSync(GITHUB_OUTPUT, `tags=${JSON.stringify(aliases)}\n`);
  console.log(`Verified ${name}@${version} ${integrity} from ${GITHUB_SHA}`);
};

const updateTag = async (tags: Record<string, unknown>, alias: string) => {
  assert.deepEqual(
    await registryState(),
    tags,
    "Tags changed after verification"
  );
  const cleanup = alias === holding;
  const { [holding]: held, ...remaining } = tags;
  const expected = cleanup ? remaining : { ...tags, [alias]: version };
  if (cleanup) {
    assert.equal(tags[toolsTag], version);
    assert.equal(tags.latest, version);
  }
  if (!isDeepStrictEqual(tags, expected)) {
    assert.equal(held, version);
    execFileSync(
      "npm",
      [
        "dist-tag",
        ...(cleanup ? ["rm", name] : ["add", `${name}@${version}`]),
        alias,
        `--registry=${registry}`,
        "--fetch-retries=0"
      ],
      { stdio: "inherit" }
    );
  }
  await waitFor(
    alias,
    async () => {
      const current = await readTags();
      if (!isDeepStrictEqual(current, expected)) {
        assert.deepEqual(current, tags, "Unexpected concurrent tag change");
        return false;
      }
      if (cleanup) {
        return true;
      }
      const response = await get(`${url}/${alias}`);
      if (response.status === 404) {
        return false;
      }
      assert.equal(response.status, 200);
      const published = record(await response.json());
      if (published.version !== version) {
        assert.equal(published.version, tags[alias]);
        return false;
      }
      assert.partialDeepStrictEqual(published, { name, dist: { integrity } });
      return true;
    },
    30
  );
  return expected;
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
    const verified = record(JSON.parse(process.env.VERIFIED_TAGS ?? ""));
    const lean = await updateTag(verified, toolsTag);
    const promoted = await updateTag(lean, "latest");
    const complete = await updateTag(promoted, holding);
    assert.deepEqual(await registryState(), complete);
    console.log(
      `Confirmed ${toolsTag} and latest → ${name}@${version} without ${holding}`
    );
    break;
  }
  default: {
    throw new Error("Expected plan, verify or promote");
  }
}
