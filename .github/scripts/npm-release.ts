import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash, X509Certificate } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { leanBaseVersion } from "../../packages/runtime/src/lean-version.ts";
import { assertNewer, releaseVersion } from "../../scripts/release-version.ts";
import { clientFilename, inspectClient } from "./client-package.ts";
import { installForAudit } from "./npm-install.ts";
import {
  checkArtifacts,
  checkProvenance,
  checkRegistry,
  scopedClients,
  verifiedProvenance,
  clientVersion,
  get,
  previewVersion,
  record,
  registry,
  repository,
  submissionAttempt,
  tagWaitMs,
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
const [operation] = process.argv.slice(2);
const initial = operation === "verify-initial";
assert.ok(TARBALL !== undefined);
const { name, manifest } = inspectClient(TARBALL);
const release = initial
  ? { version: clientVersion(name), toolsTag: `lean-${leanBaseVersion}` }
  : releaseVersion(tag);
const { toolsTag } = release;
const version =
  operation === "verify-dependency" ? clientVersion(name) : release.version;
const encoded = name.replace("/", "%2f");
const url = `${registry}/${name}`;
const tarball = `${url}/-/${path.basename(name)}-${version}.tgz`;
if (!initial) {
  assert.equal(process.env.GITHUB_REF, `refs/tags/${tag}`);
  assert.equal(process.env.VERSION, release.version);
  assert.equal(process.env.LEAN_TAG, toolsTag);
}
assert.equal(manifest.version, version);
const bytes = readFileSync(TARBALL);
const integrity = `sha512-${hash("sha512", bytes, "base64")}`;
const readTags = async () => {
  const response = await get(`${registry}/-/package/${encoded}/dist-tags`);
  assert.equal(response.status, 200);
  const tags = record(await response.json());
  return tags;
};

const registryState = async (fresh = false) =>
  await waitFor(
    `${name}@${version}`,
    async () => {
      const response = await get(`${registry}/${encoded}`);
      assert.equal(response.status, 200);
      const metadata = record(await response.json());
      assert.equal(metadata.name, name);
      const tags = await readTags();
      if (!fresh) {
        const versions = record(metadata.versions);
        if (!Object.hasOwn(versions, version)) {
          return "version missing from package metadata";
        }
        assert.partialDeepStrictEqual(versions[version], {
          dist: { integrity }
        });
        if (!isDeepStrictEqual(metadata["dist-tags"], tags)) {
          return "package metadata and dist-tags disagree";
        }
      }
      return checkRegistry(
        tag,
        metadata,
        tags,
        fresh ? undefined : integrity,
        name
      );
    },
    tagWaitMs
  );

const unpublished = async () => {
  const previous = await registryState(true);
  const exact = await get(`${url}/${version}`);
  assert.equal(exact.status, 404, "Expected an unpublished version");
  assert.ok(
    (await exact.json()) === `version not found: ${version}`,
    "Unrecognized npm response. Reconcile npm before retrying."
  );
  return previous;
};

const plan = async () => {
  const current = Number(GITHUB_RUN_ATTEMPT);
  const attempt = submissionAttempt(
    JSON.parse(readFileSync(0, "utf-8")),
    SUBMIT_STEP,
    current
  );
  if (attempt === current) {
    const previous = await unpublished();
    console.log(`previous=${JSON.stringify(previous)}`);
  }
  console.log(`attempt=${attempt}`);
};

const verify = async () => {
  const source = initial ? (process.env.INITIAL_SOURCE_SHA ?? "") : GITHUB_SHA;
  const run = initial ? (process.env.INITIAL_RUN_ID ?? "") : GITHUB_RUN_ID;
  const attempt = initial
    ? (process.env.INITIAL_ATTEMPT ?? "")
    : SUBMIT_ATTEMPT;
  assert.match(source, /^[a-f0-9]{40}$/u);
  assert.match(run, /^[1-9]\d*$/u);
  assert.match(attempt, /^[1-9]\d*$/u);
  const previous =
    !initial && GITHUB_RUN_ATTEMPT === SUBMIT_ATTEMPT
      ? record(JSON.parse(process.env.PREVIOUS_TAGS ?? ""))
      : undefined;
  const start = performance.now();
  await waitFor(`${name}@${version}`, async () => {
    const exact = await get(`${url}/${version}`);
    if (exact.status === 404) {
      return "version returned 404";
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
    for (const key of [
      "scripts",
      "publishConfig",
      "private",
      "os",
      "cpu",
      "libc",
      "optionalDependencies",
      "bundledDependencies",
      "bundleDependencies",
      "tag"
    ]) {
      assert.equal(
        published[key],
        undefined,
        `Unexpected registry field ${key}`
      );
    }
    assert.deepEqual(published.dependencies, manifest.dependencies);
    assert.deepEqual(published.peerDependencies, manifest.peerDependencies);
    assert.deepEqual(
      published.peerDependenciesMeta,
      manifest.peerDependenciesMeta
    );
    assert.deepEqual(published.bin, manifest.bin);
    assert.deepEqual(published.exports, manifest.exports);
    assert.deepEqual(published.engines, manifest.engines);
    const { attestations } = record(published.dist);
    if (attestations === undefined) {
      return "missing provenance metadata";
    }
    return await checkArtifacts(version, attestations, tarball, bytes, name);
  });
  const aliases = await waitFor(
    `${name}@${toolsTag}`,
    async () => {
      const tags = await readTags();
      if (tags[toolsTag] === version) {
        return tags;
      }
      if (previous !== undefined) {
        assert.deepEqual(tags, previous, "Unexpected concurrent tag change");
      }
      return "waiting for Lean tag";
    },
    tagWaitMs
  );
  if (initial) {
    assert.ok(
      aliases.latest === undefined ||
        aliases.latest === previewVersion ||
        aliases.latest === version
    );
    assert.deepEqual(aliases, {
      [toolsTag]: version,
      ...(aliases.latest !== undefined && { latest: aliases.latest })
    });
  } else {
    assert.deepEqual(await registryState(), aliases);
  }
  if (previous !== undefined) {
    assert.deepEqual(aliases, { ...previous, [toolsTag]: version });
  }
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-release-")
  );
  await installForAudit(directory.path, { name, version, integrity }, start);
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
    source,
    run,
    attempt,
    name,
    initial ? "main" : "tag"
  );
  assert.equal(
    new X509Certificate(certificate).subjectAltName,
    `URI:${repository}/.github/workflows/publish.yaml@${initial ? "refs/heads/main" : `refs/tags/${tag}`}`
  );
  if (!initial) {
    assert.ok(GITHUB_OUTPUT !== undefined);
    appendFileSync(GITHUB_OUTPUT, `tags=${JSON.stringify(aliases)}\n`);
  }
  console.log(`Verified ${name}@${version} ${integrity} from ${source}`);
};

const verifyDependency = async () => {
  assert.ok(scopedClients.some((client) => client === name));
  const priorTag = version
    .slice(leanBaseVersion.length + 1)
    .replace(/\.(?=\d+$)/u, "-");
  assert.equal(releaseVersion(priorTag).version, version);
  assertNewer(tag, priorTag);
  const ref = `refs/tags/${priorTag}`;
  const exact = await get(`${url}/${version}`);
  assert.equal(
    exact.status,
    200,
    `Missing exact dependency ${name}@${version}`
  );
  const published = record(await exact.json());
  assert.partialDeepStrictEqual(published, { name, version });
  for (const field of [
    "bin",
    "exports",
    "dependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "engines",
    "repository"
  ]) {
    assert.deepEqual(published[field], manifest[field], field);
  }
  const dist = record(published.dist);
  assert.equal(dist.tarball, tarball);
  const response = await get(tarball);
  assert.equal(response.status, 200);
  const downloaded = Buffer.from(await response.arrayBuffer());
  const expected = `sha512-${hash("sha512", downloaded, "base64")}`;
  assert.equal(
    expected,
    integrity,
    "Public dependency differs from tested archive"
  );
  assert.equal(dist.integrity, expected);
  assert.equal(dist.shasum, hash("sha1", downloaded));
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-dependency-")
  );
  await installForAudit(
    directory.path,
    { name, version, integrity: expected },
    performance.now()
  );
  const { statement, certificate } = verifiedProvenance(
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
    name,
    version,
    hash("sha512", downloaded)
  );
  assert.partialDeepStrictEqual(statement, {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        internalParameters: { github: { event_name: "push" } },
        externalParameters: {
          workflow: {
            repository,
            ref,
            path: ".github/workflows/publish.yaml"
          }
        }
      }
    }
  });
  assert.equal(
    new X509Certificate(certificate).subjectAltName,
    `URI:${repository}/.github/workflows/publish.yaml@${ref}`
  );
  console.log(`Verified existing dependency ${name}@${version} ${expected}`);
};

const requireRootDependencies = () => {
  assert.equal(name, "lean-plugin");
  const dependencies = record(manifest.dependencies);
  for (const client of scopedClients) {
    const { manifest: scoped } = inspectClient(clientFilename(client));
    assert.equal(dependencies[client], scoped.version);
  }
  assert.equal(
    process.env.CLI_VERIFIED,
    "true",
    "CLI dependency was not verified"
  );
  assert.equal(
    process.env.MCP_VERIFIED,
    "true",
    "MCP dependency was not verified"
  );
};

const confirmAlias = async (alias: string, tags: Record<string, unknown>) => {
  await waitFor(
    `${name}@${alias}`,
    async () => {
      const current = await readTags();
      if (!isDeepStrictEqual(current, { ...tags, [alias]: version })) {
        assert.deepEqual(current, tags, "Unexpected concurrent tag change");
        return "dist-tag not updated";
      }
      const response = await get(`${url}/${alias}`);
      if (response.status === 404) {
        return "tag returned 404";
      }
      assert.equal(response.status, 200);
      const published = record(await response.json());
      if (published.version !== version) {
        if (tags[alias] !== version) {
          assert.equal(published.version, tags[alias]);
        }
        return "tag still resolves to the previous version";
      }
      assert.partialDeepStrictEqual(published, { name, dist: { integrity } });
      return true as const;
    },
    tagWaitMs
  );
  console.log(`Confirmed ${alias} → ${name}@${version}`);
};

switch (operation) {
  case "verify-dependency": {
    await verifyDependency();
    break;
  }
  case "require-root-dependencies": {
    requireRootDependencies();
    break;
  }
  case "plan": {
    await plan();
    break;
  }
  case "recheck": {
    assert.deepEqual(
      await unpublished(),
      JSON.parse(process.env.PREVIOUS_TAGS ?? "")
    );
    break;
  }
  case "verify-initial":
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
    throw new Error("Unknown npm release operation");
  }
}
