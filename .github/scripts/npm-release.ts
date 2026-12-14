import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { releaseVersion } from "../../scripts/release-version.ts";
import {
  checkProvenance,
  checkRegistry,
  name,
  predicateType,
  record,
  repository,
  submissionAttempt
} from "./release-state.ts";

const {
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
const registry = "https://registry.npmjs.org";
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

const get = async (endpoint: string) =>
  await fetch(endpoint, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000)
  });

const waitFor = async <T>(
  description: string,
  read: () => Promise<T | false>,
  remaining = 60
): Promise<T> => {
  const result = await read();
  if (result !== false) {
    return result;
  }
  if (remaining === 1) {
    throw new Error(
      `Could not confirm ${description}. Reconcile npm before retrying.`
    );
  }
  console.error(`Waiting for ${description} on npm`);
  await setTimeout(10_000);
  return await waitFor(description, read, remaining - 1);
};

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
    const tags = await readTags();
    if (
      record(published.dist).attestations === undefined ||
      tags[holding] === undefined
    ) {
      return false;
    }
    assert.partialDeepStrictEqual(published.dist, {
      attestations: { provenance: { predicateType } }
    });
    const download = await get(tarball);
    if (download.status === 404) {
      return false;
    }
    assert.equal(download.status, 200);
    assert.ok(
      bytes.equals(Buffer.from(await download.arrayBuffer())),
      "Registry tarball differs from CI"
    );
    return true;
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
  console.log(`Verified ${name}@${version} ${integrity} from ${GITHUB_SHA}`);
};

const promote = async (alias: string) => {
  const tags = await registryState();
  if (alias === "latest") {
    assert.equal(tags[toolsTag], version);
  }
  if (tags[alias] !== version) {
    execFileSync(
      "npm",
      [
        "dist-tag",
        "add",
        `${name}@${version}`,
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
      assert.equal(current[holding], version);
      if (current[alias] !== version) {
        assert.equal(
          current[alias],
          tags[alias],
          "Unexpected concurrent tag change"
        );
        return false;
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
    await promote(toolsTag);
    await promote("latest");
    assert.partialDeepStrictEqual(await registryState(), {
      [toolsTag]: version,
      latest: version
    });
    break;
  }
  default: {
    throw new Error("Expected plan, verify or promote");
  }
}
