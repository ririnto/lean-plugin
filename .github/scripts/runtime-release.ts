import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  appendFile,
  mkdtempDisposable,
  readdir,
  readFile,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import packageInfo from "../../package.json" with { type: "json" };
import type { RuntimePackage } from "../../src/lean-version.ts";
import {
  checkRuntimePackage,
  commonPackages,
  hostPlatform,
  leanBaseVersion,
  leanPlatforms,
  runtimePackage,
  runtimeFiles,
  nativeFiles,
  nativeLibrary,
  runtimeVersion
} from "../../src/lean-version.ts";
import { clientFilename, inspectClient } from "./client-package.ts";
import { checkPayloadSize } from "./npm-payload.ts";
import {
  clients,
  get,
  provenanceStatement,
  provenanceUrl,
  readProvenance,
  record,
  registry,
  repository,
  tagWaitMs,
  verifiedProvenance,
  waitFor
} from "./release-state.ts";

const repo = "ririnto/lean-plugin";
const tag = `lean-${leanBaseVersion}`;
const stubVersion = "0.0.0-stage";
const filename = ({ name }: RuntimePackage) => `${path.basename(name)}.tgz`;
const publishArgs = (file: string) => [
  "publish",
  file,
  "--access",
  "public",
  "--tag",
  tag,
  "--ignore-scripts",
  `--registry=${registry}`
];

export const checkRuntimeManifest = (
  value: unknown,
  target: RuntimePackage
) => {
  const manifest = record(value);
  checkRuntimePackage(manifest, target);
  assert.partialDeepStrictEqual(manifest, {
    license: "SEE LICENSE IN LICENSES",
    repository: { type: "git", url: `git+${repository}.git` }
  });
};

const integrity = async (file: string) => {
  const digest = createHash("sha512");
  await pipeline(createReadStream(file), digest);
  return `sha512-${digest.digest("base64")}`;
};

const inspectArchive = (archive: string, target: RuntimePackage) => {
  const entries = execFileSync("tar", ["-tzf", archive], {
    encoding: "utf-8",
    maxBuffer: 8 * 1024 * 1024
  })
    .trimEnd()
    .split("\n");
  const inventory = new Set(entries);
  assert.equal(inventory.size, entries.length);
  const required = ["LICENSE", "LICENSES", "NOTICE", "package.json"];
  if ("os" in target) {
    required.push(...nativeFiles);
  } else if ("part" in target) {
    required.push("README.md", "modules.ltar");
  } else {
    required.push(...runtimeFiles);
  }
  for (const file of required) {
    assert.ok(
      inventory.delete(`package/${file}`),
      `Missing runtime file ${file}`
    );
  }
  if ("os" in target) {
    const extension = target.os === "linux" ? "so" : "dylib";
    for (const library of [
      "libInit_shared",
      "libLake_shared",
      "libleanshared"
    ]) {
      assert.ok(
        inventory.has(`package/lib/lean/${library}.${extension}`),
        library
      );
    }
    for (const file of inventory) {
      assert.ok(
        file.startsWith("package/") &&
          nativeLibrary(file.slice("package/".length)),
        file
      );
    }
  } else {
    assert.deepEqual([...inventory], []);
  }
  const manifest = execFileSync("tar", [
    "-xOzf",
    archive,
    "package/package.json"
  ]);
  checkRuntimeManifest(JSON.parse(manifest.toString()), target);
  return manifest.length;
};

const checkVersion = (
  value: unknown,
  target: RuntimePackage,
  expected?: string,
  source: "version" | "metadata" = "version"
) => {
  const { name } = target;
  const published = record(value);
  if (source === "version") {
    checkRuntimeManifest(published, target);
  } else {
    assert.ok(published.name === undefined || published.name === name);
    assert.ok(
      published.version === undefined || published.version === runtimeVersion
    );
  }
  const dist = record(published.dist);
  const url = `${registry}/${name}/-/${path.basename(name)}-${runtimeVersion}.tgz`;
  if (source === "version" || dist.tarball !== undefined) {
    assert.equal(dist.tarball, url);
  }
  if (expected !== undefined) {
    assert.ok(
      dist.integrity === expected,
      `Existing ${name}@${runtimeVersion} differs from the tested archive`
    );
  }
  const provenance =
    dist.attestations === undefined
      ? undefined
      : provenanceUrl(name, runtimeVersion, dist.attestations);
  return { dist, url, provenance };
};

export const runtimeArchive = async (
  target: RuntimePackage,
  expected?: string
) => {
  const read = async () => {
    const response = await get(`${registry}/${target.name}/${runtimeVersion}`);
    if (response.status === 404) {
      return "version returned 404";
    }
    assert.equal(response.status, 200);
    const { dist, url, provenance } = checkVersion(
      await response.json(),
      target,
      expected
    );
    if (provenance === undefined) {
      return "missing provenance metadata";
    }
    if (expected !== undefined) {
      const proof = await readProvenance(provenance);
      if (typeof proof === "string") {
        return proof;
      }
      const digest = digestHex(expected);
      const statement = provenanceStatement(
        proof,
        target.name,
        runtimeVersion,
        digest
      );
      checkRuntimeSource(statement);
    }
    const archive = await fetch(url, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(300_000)
    });
    if (archive.status === 404) {
      await archive.body?.cancel();
      return "tarball returned 404";
    }
    assert.equal(archive.status, 200);
    assert.ok(archive.body);
    return { body: archive.body, integrity: dist.integrity };
  };
  const label = `${target.name}@${runtimeVersion}`;
  if (expected !== undefined) {
    return await waitFor(label, read);
  }
  const archive = await read();
  assert.ok(typeof archive !== "string", `Missing signed ${label}`);
  return archive;
};

const installOptions = (target: RuntimePackage) => [
  "--ignore-scripts",
  ...("os" in target
    ? [
        `--os=${target.os}`,
        `--cpu=${target.cpu}`,
        ...(target.os === "linux" ? ["--libc=glibc"] : []),
        "--include=optional"
      ]
    : ["--omit=optional"]),
  "--no-audit",
  "--no-fund",
  `--registry=${registry}`
];

const installManifest = (target: RuntimePackage) => ({
  ["os" in target ? "optionalDependencies" : "dependencies"]: {
    [target.name]: runtimeVersion
  }
});

const missingOptional = async (target: RuntimePackage, expected: string) => {
  const response = await fetch(
    `${registry}/${target.name.replace("/", "%2f")}`,
    {
      cache: "no-store",
      headers: { accept: "application/json", "npm-command": "install" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000)
    }
  );
  assert.equal(response.status, 200);
  const metadata = record(await response.json());
  assert.equal(metadata.name, target.name);
  const versions = record(metadata.versions);
  if (Object.hasOwn(versions, runtimeVersion)) {
    checkVersion(versions[runtimeVersion], target, expected, "metadata");
    return false;
  }
  const tags = Object.values(record(metadata["dist-tags"]));
  assert.ok(
    tags.length > 0 &&
      tags.every(
        (value) => typeof value === "string" && Object.hasOwn(versions, value)
      )
  );
  return true;
};

const resolveLock = async (target: RuntimePackage, expected: string) => {
  const { name } = target;
  await using attempt = await mkdtempDisposable(
    path.join(tmpdir(), "lean-resolve-")
  );
  const manifest = installManifest(target);
  await writeFile(
    path.join(attempt.path, "package.json"),
    JSON.stringify(manifest)
  );
  const result = childProcess.spawnSync(
    "npm",
    [
      "install",
      "--package-lock-only",
      "--prefer-online",
      "--fetch-retries=0",
      "--json",
      ...installOptions(target)
    ],
    { cwd: attempt.path, encoding: "utf-8", timeout: 60_000 }
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const entries = await readdir(attempt.path);
  const files = entries.toSorted();
  if (result.status !== 0) {
    assert.deepEqual(files, ["package.json"]);
    const failure = `npm failed to resolve ${name}@${runtimeVersion}`;
    let error: Record<string, unknown>;
    try {
      error = record(record(JSON.parse(result.stdout)).error);
    } catch {
      throw new Error(failure);
    }
    assert.ok(
      result.status === 1 &&
        error.code === "ETARGET" &&
        error.summary ===
          `No matching version found for ${name}@${runtimeVersion}.`,
      failure
    );
    return "npm returned ETARGET for the tested version";
  }
  assert.deepEqual(files, ["package-lock.json", "package.json"]);
  const lock = await readFile(path.join(attempt.path, "package-lock.json"));
  const packages = record(record(JSON.parse(lock.toString())).packages);
  assert.partialDeepStrictEqual(packages[""], manifest);
  const key = `node_modules/${name}`;
  if ("os" in target && !Object.hasOwn(packages, key)) {
    assert.deepEqual(Object.keys(packages), [""]);
    assert.ok(
      await missingOptional(target, expected),
      `npm omitted the available platform ${name}`
    );
    return "platform version missing from npm install metadata";
  }
  assert.partialDeepStrictEqual(packages[key], {
    version: runtimeVersion,
    resolved: `${registry}/${name}/-/${path.basename(name)}-${runtimeVersion}.tgz`,
    integrity: expected
  });
  return lock;
};

export const resolveRuntime = async (
  target: RuntimePackage,
  expected: string,
  start: number
) =>
  await waitFor(
    `${target.name}@${runtimeVersion} installation`,
    async () => await resolveLock(target, expected),
    undefined,
    start
  );

const signedRuntime = async (target: RuntimePackage, expected?: string) => {
  const { name } = target;
  const start = performance.now();
  const archive = await runtimeArchive(target, expected);
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-registry-")
  );
  const file = path.join(directory.path, filename(target));
  await pipeline(archive.body, createWriteStream(file, { flags: "wx" }));
  const checked = await integrity(file);
  assert.equal(checked, archive.integrity);
  execFileSync(
    "gh",
    [
      "attestation",
      "verify",
      file,
      "--repo",
      repo,
      "--signer-workflow",
      `${repo}/.github/workflows/publish.yaml`,
      "--source-ref",
      "refs/heads/main",
      "--deny-self-hosted-runners"
    ],
    { stdio: "inherit" }
  );
  inspectArchive(file, target);
  await using auditDirectory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-runtime-audit-")
  );
  const direct = expected === undefined && !("os" in target);
  await writeFile(
    path.join(auditDirectory.path, "package.json"),
    JSON.stringify(direct ? {} : installManifest(target))
  );
  if (expected !== undefined) {
    const lock = await resolveRuntime(target, checked, start);
    await writeFile(path.join(auditDirectory.path, "package-lock.json"), lock);
  }
  execFileSync(
    "npm",
    [
      ...(expected === undefined ? ["install"] : ["ci", "--fetch-retries=0"]),
      ...(direct ? [`${name}@${runtimeVersion}`] : []),
      ...installOptions(target)
    ],
    { cwd: auditDirectory.path, stdio: "inherit" }
  );
  await readFile(
    path.join(auditDirectory.path, "node_modules", name, "package.json")
  );
  await verifyInstalled(auditDirectory.path, [target], { [name]: checked });
  console.log(`Verified ${name}@${runtimeVersion} ${checked}`);
  return checked;
};

const digestHex = (expected: string) =>
  Buffer.from(expected.slice("sha512-".length), "base64").toString("hex");

const checkRuntimeSource = (statement: Record<string, unknown>) => {
  assert.partialDeepStrictEqual(statement, {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        internalParameters: { github: { event_name: "workflow_dispatch" } },
        externalParameters: {
          workflow: {
            repository,
            ref: "refs/heads/main",
            path: ".github/workflows/publish.yaml"
          }
        }
      }
    }
  });
};

const verifyInstalled = async (
  cwd: string,
  targets: readonly RuntimePackage[],
  checked: Record<string, unknown>
) => {
  const { packages } = record(
    JSON.parse(await readFile(path.join(cwd, "package-lock.json"), "utf-8"))
  );
  const report: unknown = JSON.parse(
    execFileSync(
      "npm",
      [
        "audit",
        "signatures",
        "--include-attestations",
        "--json",
        `--registry=${registry}`
      ],
      { cwd, encoding: "utf-8", maxBuffer: 16_777_216 }
    )
  );
  for (const { name } of targets) {
    const expected = checked[name];
    assert.ok(typeof expected === "string");
    assert.partialDeepStrictEqual(record(packages)[`node_modules/${name}`], {
      version: runtimeVersion,
      integrity: expected
    });
    const { statement, certificate } = verifiedProvenance(
      report,
      name,
      runtimeVersion,
      digestHex(expected)
    );
    checkRuntimeSource(statement);
    assert.equal(
      new X509Certificate(certificate).subjectAltName,
      `URI:${repository}/.github/workflows/publish.yaml@refs/heads/main`
    );
  }
};

export const verifyInstalledRuntime = async (
  cwd: string,
  platform: (typeof leanPlatforms)[number],
  integrities: string
) => {
  await verifyInstalled(
    cwd,
    [...commonPackages, platform],
    record(JSON.parse(integrities))
  );
};

const checkMain = () => {
  assert.equal(process.env.GITHUB_REPOSITORY, repo);
  assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert.equal(process.env.RUNTIME_VERSION, runtimeVersion);
  const current = execFileSync(
    "gh",
    ["api", `repos/${repo}/git/ref/heads/main`, "--jq", ".object.sha"],
    { encoding: "utf-8" }
  ).trim();
  assert.equal(current, process.env.GITHUB_SHA);
};

export const checkRun = (value: unknown, commit: string) => {
  assert.partialDeepStrictEqual(value, {
    event: "push",
    path: ".github/workflows/check.yaml",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: commit,
    head_repository: { full_name: repo }
  });
};

const checkSource = () => {
  checkMain();
  const { CHECKED_RUN, GITHUB_SHA } = process.env;
  if (CHECKED_RUN !== undefined && CHECKED_RUN !== "") {
    assert.match(CHECKED_RUN, /^[1-9]\d*$/u);
    assert.ok(GITHUB_SHA !== undefined);
    checkRun(
      JSON.parse(
        execFileSync(
          "gh",
          ["api", `repos/${repo}/actions/runs/${CHECKED_RUN}`],
          { encoding: "utf-8" }
        )
      ),
      GITHUB_SHA
    );
  }
};

const prepare = async (preflight: boolean) => {
  checkMain();
  assert.equal(
    execFileSync("pnpm", ["--version"], { encoding: "utf-8" }).trim(),
    "12.28.0"
  );
  assert.equal(
    execFileSync("npm", ["--version"], { encoding: "utf-8" }).trim(),
    "11.21.3"
  );
  assert.ok(process.env.RUNNER_TEMP !== undefined);
  const root = path.join(process.env.RUNNER_TEMP, "runtimes");
  const shared = path.join(root, "runtime-common");
  const folders = await readdir(root);
  assert.equal(folders.length, leanPlatforms.length + 1);
  const sharedFiles = await readdir(shared);
  assert.deepEqual(
    sharedFiles.toSorted(),
    commonPackages.map(filename).toSorted()
  );
  const modules: Record<string, string> = {};
  return await Array.fromAsync(
    [...commonPackages, ...leanPlatforms],
    async (target: RuntimePackage) => {
      let folder = shared;
      if ("os" in target) {
        folder = path.join(root, `runtime-${target.platform}`);
        const files = await readdir(folder);
        assert.deepEqual(
          files.toSorted(),
          [filename(target), "runtime.integrity"].toSorted()
        );
        const tested = await readFile(
          path.join(folder, "runtime.integrity"),
          "utf-8"
        );
        assert.deepEqual(
          JSON.parse(tested),
          modules,
          `The shared modules tested on ${target.name} differ from the release artifacts`
        );
      }
      const file = path.join(folder, filename(target));
      const { size } = await stat(file);
      checkPayloadSize(size, 0);
      const expected = await integrity(file);
      if (!("os" in target)) {
        modules[target.name] = expected;
      }
      if (preflight) {
        checkPayloadSize(size, inspectArchive(file, target));
        const summary = record(
          JSON.parse(
            execFileSync(
              "pnpm",
              [...publishArgs(file), "--dry-run", "--json"],
              {
                encoding: "utf-8"
              }
            )
          )
        );
        assert.partialDeepStrictEqual(summary, {
          name: target.name,
          version: runtimeVersion,
          size,
          integrity: expected
        });
        console.log(JSON.stringify(summary));
      }
      return { target, file, expected };
    }
  );
};

export const runtimeState = (
  value: unknown,
  target: RuntimePackage,
  before?: Record<string, unknown>
) => {
  const { name } = target;
  const preview =
    "os" in target ? "4.38.0-nightly-2026-12-09" : "4.38.0-alpha.20261209.1";
  const metadata = record(value);
  assert.equal(metadata.name, name);
  const versions = record(metadata.versions);
  const tags = record(metadata["dist-tags"]);
  const exists = Object.hasOwn(versions, runtimeVersion);
  for (const [previous, entry] of Object.entries(versions)) {
    if (previous === stubVersion) {
      assert.partialDeepStrictEqual(entry, {
        name,
        version: previous,
        stub: true
      });
      if (Object.values(tags).includes(previous)) {
        assert.deepEqual(
          Object.keys(versions).toSorted(),
          exists ? [stubVersion, runtimeVersion] : [stubVersion]
        );
        assert.deepEqual(tags, {
          latest: stubVersion,
          ...(exists && { [tag]: runtimeVersion })
        });
      }
      continue;
    }
    if (previous === preview) {
      continue;
    }
    assert.match(
      previous,
      /^\d+\.\d+\.\d+-nightly-\d{4}-\d{2}-\d{2}(?:\.\d+)?$/u
    );
    assert.ok(
      previous.localeCompare(runtimeVersion, "en", { numeric: true }) <= 0,
      `Refusing to roll back ${name}`
    );
  }
  if (tags.latest === undefined) {
    assert.deepEqual(Object.keys(tags), [tag]);
    assert.ok(
      typeof tags[tag] === "string" && Object.hasOwn(versions, tags[tag])
    );
    for (const previous of Object.keys(versions)) {
      assert.ok([stubVersion, runtimeVersion, preview].includes(previous));
    }
  } else {
    assert.ok(
      typeof tags.latest === "string" && Object.hasOwn(versions, tags.latest)
    );
  }
  if (tags[tag] !== undefined) {
    const current = tags[tag];
    assert.ok(typeof current === "string" && Object.hasOwn(versions, current));
  }
  if (before !== undefined) {
    const expected = { ...before };
    if (tags[tag] === runtimeVersion) {
      expected[tag] = runtimeVersion;
      if (before.latest === stubVersion && tags.latest === runtimeVersion) {
        expected.latest = runtimeVersion;
      }
    }
    assert.deepEqual(tags, expected, "Unexpected concurrent tag change");
  }
  return { tags, exists };
};

const readState = async (
  target: RuntimePackage,
  before?: {
    tags: Record<string, unknown>;
    exists: boolean;
    history: string[];
  },
  expected?: string
) => {
  const response = await get(`${registry}/${target.name.replace("/", "%2f")}`);
  assert.equal(response.status, 200, `Missing public package ${target.name}`);
  const metadata = record(await response.json());
  const { [runtimeVersion]: published, ...previous } = record(
    metadata.versions
  );
  const exists = published !== undefined;
  const history = Object.keys(previous).toSorted();
  if (exists && expected !== undefined) {
    checkVersion(published, target, expected, "metadata");
    const tags = record(metadata["dist-tags"]);
    if (tags[tag] !== runtimeVersion) {
      assert.ok(!Object.values(tags).includes(runtimeVersion));
      metadata.versions = previous;
    }
  }
  const { tags } = runtimeState(metadata, target, before?.tags);
  if (before !== undefined) {
    assert.ok(!before.exists || exists, "Published runtime disappeared");
    const replacedStub =
      before.tags.latest === stubVersion &&
      tags.latest === runtimeVersion &&
      history.length === 0;
    if (!replacedStub) {
      assert.deepEqual(
        history,
        before.history,
        "Unexpected runtime version change"
      );
    }
  }
  return { tags, exists, history };
};

export const planRuntime = async (target: RuntimePackage, expected: string) => {
  let state = await readState(target, undefined, expected);
  if (state.exists && state.tags[tag] === runtimeVersion) {
    return state;
  }
  if (!state.exists) {
    const response = await get(`${registry}/${target.name}/${runtimeVersion}`);
    if (response.status === 404) {
      assert.ok(
        (await response.json()) === `version not found: ${runtimeVersion}`,
        "Unrecognized npm response. Reconcile npm before retrying."
      );
      return state;
    }
    assert.equal(response.status, 200);
    checkVersion(await response.json(), target, expected);
  }
  return await waitFor(
    target.name,
    async () => {
      state = await readState(target, state, expected);
      if (!state.exists) {
        return "version missing from package metadata";
      }
      return state.tags[tag] === runtimeVersion
        ? state
        : "waiting for Lean tag";
    },
    tagWaitMs
  );
};

const publish = async () => {
  assert.ok((process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "") !== "");
  assert.ok((process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "") !== "");
  assert.equal(process.env.NODE_AUTH_TOKEN ?? "", "");
  assert.equal(process.env.NPM_TOKEN ?? "", "");
  const artifacts = await prepare(false);
  const plan = await Array.fromAsync(
    artifacts,
    async ({ target, file, expected }) => {
      const state = await planRuntime(target, expected);
      if (state.exists) {
        assert.equal(await signedRuntime(target, expected), expected);
      } else {
        assert.equal(
          process.env.GITHUB_RUN_ATTEMPT,
          "1",
          "Reconcile missing submissions before a new dispatch"
        );
        assert.notEqual(state.tags[tag], runtimeVersion);
      }
      return { target, file, expected, state };
    }
  );
  const [integration, ...dependencies] = plan;
  assert.equal(integration.target.name, runtimePackage.name);
  const ordered = [...dependencies, integration];
  await Array.fromAsync(ordered, async ({ target, file, expected, state }) => {
    if (!state.exists) {
      assert.deepEqual(await planRuntime(target, expected), state);
      checkMain();
      execFileSync("pnpm", [...publishArgs(file), "--provenance"], {
        stdio: "inherit"
      });
      assert.equal(await signedRuntime(target, expected), expected);
    }
  });
  await Array.fromAsync(ordered, async ({ target, state, expected }) => {
    const current = await waitFor<Record<string, unknown>>(
      `${target.name} ${tag}`,
      async () => {
        const { tags: updated } = await readState(target, state, expected);
        return updated[tag] === runtimeVersion
          ? updated
          : "waiting for Lean tag";
      },
      tagWaitMs
    );
    if (current.latest !== runtimeVersion) {
      checkMain();
      execFileSync(
        "npm",
        [
          "dist-tag",
          "add",
          `${target.name}@${runtimeVersion}`,
          "latest",
          "--fetch-retries=0",
          `--registry=${registry}`
        ],
        { stdio: "inherit" }
      );
      await waitFor(
        target.name,
        async () => {
          const { tags: updated } = await readState(
            target,
            undefined,
            expected
          );
          if (updated.latest !== runtimeVersion) {
            assert.deepEqual(updated, current);
            return "waiting for latest";
          }
          assert.deepEqual(updated, { ...current, latest: runtimeVersion });
          return true as const;
        },
        tagWaitMs
      );
    }
  });
};

const subject = (
  name: string,
  version: string,
  file: string,
  expected: string,
  artifact: string
) => ({
  filename: path.basename(file),
  artifact,
  name: `pkg:npm/${name.replace("@", "%40")}@${version}`,
  digest: `sha512:${Buffer.from(expected.slice("sha512-".length), "base64").toString("hex")}`
});

if (import.meta.main) {
  switch (process.argv[2]) {
    case "source": {
      checkSource();
      break;
    }
    case "prepare": {
      const artifacts = await prepare(true);
      const [modules] = artifacts;
      assert.equal(modules.target.name, runtimePackage.name);
      assert.ok(process.env.GITHUB_OUTPUT !== undefined);
      const subjects = artifacts.map(({ target, file, expected }) =>
        subject(
          target.name,
          runtimeVersion,
          file,
          expected,
          path.basename(path.dirname(file))
        )
      );
      if (process.env.PUBLISH_RUNTIME === "false") {
        assert.ok(process.env.RUNNER_TEMP !== undefined);
        const folder = path.join(process.env.RUNNER_TEMP, "clients");
        const files = await readdir(folder);
        assert.deepEqual(
          files.toSorted(),
          clients.map(clientFilename).toSorted()
        );
        subjects.push(
          ...(await Promise.all(
            clients.map(async (name) => {
              const file = path.join(folder, clientFilename(name));
              inspectClient(file);
              return subject(
                name,
                packageInfo.version,
                file,
                await integrity(file),
                "lean-plugin-clients"
              );
            })
          ))
        );
      }
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `subjects=${JSON.stringify(subjects)}\n`
      );
      break;
    }
    case "publish": {
      await publish();
      break;
    }
    case "verify": {
      assert.ok(hostPlatform);
      assert.equal(hostPlatform.platform, process.env.PLATFORM);
      const verified: Record<string, string> = {};
      await Array.fromAsync(
        [...commonPackages, hostPlatform],
        async (target) => {
          const { tags } = await readState(target);
          assert.equal(tags[tag], runtimeVersion);
          assert.equal(tags.latest, runtimeVersion);
          verified[target.name] = await signedRuntime(target);
        }
      );
      assert.ok(process.env.GITHUB_ENV !== undefined);
      await appendFile(
        process.env.GITHUB_ENV,
        `RUNTIME_INTEGRITY=${JSON.stringify(verified)}\n`
      );
      break;
    }
    default: {
      throw new Error("Expected source, prepare, publish, or verify");
    }
  }
}
