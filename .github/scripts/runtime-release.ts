import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  appendFile,
  mkdtempDisposable,
  readdir,
  readFile,
  stat
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import runtime from "../../packages/runtime/package.json" with { type: "json" };
import type { RuntimePackage } from "../../packages/runtime/src/lean-version.ts";
import {
  checkRuntimePackage,
  commonPackages,
  hostPlatform,
  leanBaseVersion,
  leanPlatforms,
  runtimeAlias,
  runtimePackage,
  nativeFiles,
  nativeLibrary,
  runtimeVersion
} from "../../packages/runtime/src/lean-version.ts";
import { clientFilename, inspectClient } from "./client-package.ts";
import { checkPayloadSize } from "./npm-payload.ts";
import {
  auditSignatures,
  installRegistryPackage,
  scopedClients,
  clientVersion,
  get,
  provenanceStatement,
  provenanceUrl,
  readProvenance,
  record,
  registry,
  repository,
  submissionAttempt,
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

const inspectArchive = (
  archive: string,
  target: RuntimePackage,
  source: "built" | "published"
) => {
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
    for (const file of ["README.md", ...runtime.files]) {
      if (
        !required.includes(file) &&
        (source === "built" ||
          file !== "dist/runtime-metadata.js" ||
          inventory.has(`package/${file}`))
      ) {
        required.push(file);
      }
    }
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
  if (!runtimeState(metadata, target).exists) {
    return true;
  }
  checkVersion(
    record(metadata.versions)[runtimeVersion],
    target,
    expected,
    "metadata"
  );
  return false;
};

export const installRuntime = async (
  cwd: string,
  target: RuntimePackage,
  expected: string,
  start: number | undefined
) => {
  const expectedPackage = {
    name: target.name,
    version: runtimeVersion,
    integrity: expected
  };
  await ("os" in target
    ? installRegistryPackage(
        cwd,
        expectedPackage,
        start,
        [
          `--os=${target.os}`,
          `--cpu=${target.cpu}`,
          ...(target.os === "linux" ? ["--libc=glibc"] : []),
          "--include=optional"
        ],
        async () => await missingOptional(target, expected)
      )
    : installRegistryPackage(cwd, expectedPackage, start, ["--omit=optional"]));
};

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
  inspectArchive(file, target, expected === undefined ? "published" : "built");
  await using auditDirectory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-runtime-audit-")
  );
  await installRuntime(
    auditDirectory.path,
    target,
    checked,
    expected === undefined ? undefined : start
  );
  await checkInstalled(auditDirectory.path, [target], { [name]: checked });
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

const checkInstalled = async (
  cwd: string,
  targets: readonly RuntimePackage[],
  checked: Record<string, unknown>,
  fromClient = false
) => {
  const { packages } = record(
    JSON.parse(await readFile(path.join(cwd, "package-lock.json"), "utf-8"))
  );
  const report = auditSignatures(cwd);
  for (const { name } of targets) {
    const expected = checked[name];
    assert.ok(typeof expected === "string");
    const location = `node_modules/${fromClient && name === runtimePackage.name ? runtimeAlias : name}`;
    assert.partialDeepStrictEqual(record(packages)[location], {
      version: runtimeVersion,
      integrity: expected
    });
    const { statement, certificate } = verifiedProvenance(
      report,
      name,
      runtimeVersion,
      digestHex(expected),
      location
    );
    checkRuntimeSource(statement);
    assert.equal(
      new X509Certificate(certificate).subjectAltName,
      `URI:${repository}/.github/workflows/publish.yaml@refs/heads/main`
    );
  }
};

export const checkInstalledRuntime = async (
  cwd: string,
  platform: (typeof leanPlatforms)[number],
  integrities: string
) => {
  await checkInstalled(
    cwd,
    [...commonPackages, platform],
    record(JSON.parse(integrities)),
    true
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

export const checkRuntimeJobs = (
  inventory: unknown,
  commit: string,
  run: string,
  reusable: boolean
) => {
  assert.ok(Array.isArray(inventory) && inventory.length > 0);
  const pages = inventory.map(record);
  const jobs = pages.flatMap((page) => {
    assert.ok(Array.isArray(page.jobs));
    return page.jobs.map(record);
  });
  assert.ok(pages.every((page) => page.total_count === jobs.length));
  for (const job of [
    "linux-proof",
    "macos-proof",
    "linux-arm64-proof",
    "macos-x64-proof"
  ]) {
    const name = reusable ? `runtime-build / ${job}` : job;
    const matching = jobs.filter((entry) => entry.name === name);
    const attempts = new Map<number, Record<string, unknown>>();
    for (const entry of matching) {
      const attempt = entry.run_attempt;
      assert.ok(
        typeof attempt === "number" &&
          Number.isSafeInteger(attempt) &&
          attempt > 0
      );
      assert.equal(String(entry.run_id), run);
      assert.equal(entry.head_sha, commit);
      assert.ok(!attempts.has(attempt), `Duplicate runtime proof ${name}`);
      attempts.set(attempt, entry);
    }
    assert.ok(matching.length, `Missing runtime proof ${name}`);
    assert.partialDeepStrictEqual(attempts.get(Math.max(...attempts.keys())), {
      status: "completed",
      conclusion: "success"
    });
  }
};

const checkSource = () => {
  checkMain();
  const { CHECKED_RUN, GITHUB_RUN_ID, GITHUB_SHA } = process.env;
  assert.ok(GITHUB_SHA !== undefined);
  const reuse = CHECKED_RUN !== undefined && CHECKED_RUN !== "";
  const run = reuse ? CHECKED_RUN : GITHUB_RUN_ID;
  assert.ok(run !== undefined && /^[1-9]\d*$/u.test(run));
  const endpoint = `repos/${repo}/actions/runs/${run}`;
  if (reuse) {
    checkRun(
      JSON.parse(execFileSync("gh", ["api", endpoint], { encoding: "utf-8" })),
      GITHUB_SHA
    );
  }
  checkRuntimeJobs(
    JSON.parse(
      execFileSync(
        "gh",
        [
          "api",
          "--paginate",
          "--slurp",
          `${endpoint}/jobs?filter=all&per_page=100`
        ],
        { encoding: "utf-8" }
      )
    ),
    GITHUB_SHA,
    run,
    !reuse
  );
};

const prepare = async () => {
  checkMain();
  assert.ok(process.env.RUNNER_TEMP !== undefined);
  const root = path.join(process.env.RUNNER_TEMP, "runtimes");
  const publishes = process.env.PUBLISH_RUNTIME === "true";
  if (publishes) {
    assert.equal(
      execFileSync("pnpm", ["--version"], {
        cwd: root,
        encoding: "utf-8"
      }).trim(),
      "12.28.0"
    );
  }
  assert.equal(
    execFileSync("npm", ["--version"], { encoding: "utf-8" }).trim(),
    "11.21.3"
  );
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
      checkPayloadSize(size, inspectArchive(file, target, "built"));
      const expected = await integrity(file);
      if (!("os" in target)) {
        modules[target.name] = expected;
      }
      const packed: unknown = JSON.parse(
        execFileSync(
          publishes ? "pnpm" : "npm",
          publishes
            ? [...publishArgs(file), "--dry-run", "--json"]
            : [
                "pack",
                "--dry-run",
                "--json",
                "--offline",
                "--ignore-scripts",
                file
              ],
          { cwd: folder, encoding: "utf-8" }
        )
      );
      if (!publishes) {
        assert.ok(Array.isArray(packed) && packed.length === 1);
      }
      const summary = record(Array.isArray(packed) ? packed[0] : packed);
      assert.partialDeepStrictEqual(summary, {
        name: target.name,
        version: runtimeVersion,
        size,
        integrity: expected
      });
      console.log(JSON.stringify(summary));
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
    } else if (previous !== preview) {
      assert.match(
        previous,
        /^\d+\.\d+\.\d+-(?:nightly-\d{4}-\d{2}-\d{2}|rc\d+)(?:\.\d+)?$/u
      );
      assert.ok(
        previous.localeCompare(runtimeVersion, "en", { numeric: true }) <= 0,
        `Refusing to roll back ${name}`
      );
    }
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
  expected?: string,
  allowPromotion = false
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
  const previousTags = before?.tags;
  const tagsBefore =
    allowPromotion &&
    previousTags !== undefined &&
    record(metadata["dist-tags"]).latest === runtimeVersion &&
    previousTags.latest !== stubVersion
      ? { ...previousTags, latest: runtimeVersion }
      : previousTags;
  const { tags } = runtimeState(metadata, target, tagsBefore);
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

type RuntimeState = Awaited<ReturnType<typeof planRuntime>>;

const runtimeSelection = () => {
  const target = [...commonPackages, ...leanPlatforms].find(
    ({ name }) => name === process.env.RUNTIME_PACKAGE
  );
  assert.ok(target);
  const expected = process.env.EXPECTED_INTEGRITY ?? "";
  assert.match(expected, /^sha512-[A-Za-z0-9+/]{86}==$/u);
  const raw = record(JSON.parse(process.env.PREVIOUS_STATE ?? ""));
  assert.ok(typeof raw.exists === "boolean");
  assert.ok(Array.isArray(raw.history));
  const history: string[] = raw.history.map((entry: unknown) => {
    assert.ok(typeof entry === "string");
    return entry;
  });
  const before: RuntimeState = {
    exists: raw.exists,
    history,
    tags: record(raw.tags)
  };
  assert.ok(process.env.RUNNER_TEMP !== undefined);
  return {
    target,
    expected,
    before,
    file: path.join(process.env.RUNNER_TEMP, "checked", filename(target))
  };
};

const checkPublisher = () => {
  checkMain();
  assert.ok((process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "") !== "");
  assert.ok((process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ?? "") !== "");
  assert.equal(process.env.NODE_AUTH_TOKEN ?? "", "");
  assert.equal(process.env.NPM_TOKEN ?? "", "");
  assert.equal(
    execFileSync("npm", ["--version"], { encoding: "utf-8" }).trim(),
    "11.21.3"
  );
};

const checkSelectedArchive = async (
  selected: ReturnType<typeof runtimeSelection>
) => {
  const { file, target, expected } = selected;
  const { size } = await stat(file);
  checkPayloadSize(size, inspectArchive(file, target, "built"));
  assert.equal(await integrity(file), expected);
};

const reconciledRuntimeState = async (
  target: RuntimePackage,
  expected: string,
  before: RuntimeState
) => await readState(target, before, expected, true);

export const planRuntimeSubmission = async (
  target: RuntimePackage,
  expected: string,
  before: RuntimeState,
  history: unknown,
  current: number,
  jobName: string
) => {
  const attempt = submissionAttempt(
    history,
    "Submit runtime package",
    current,
    jobName
  );
  const state = await planRuntime(target, expected);
  assert.deepEqual(
    await reconciledRuntimeState(target, expected, before),
    state
  );
  if (state.exists) {
    return false;
  }
  assert.equal(
    attempt,
    current,
    "Reconcile the previous runtime submission before retrying"
  );
  assert.deepEqual(state, before);
  return true;
};

const planSubmission = async () => {
  checkPublisher();
  const selected = runtimeSelection();
  await checkSelectedArchive(selected);
  const { target, expected, before } = selected;
  const history: unknown = JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}/jobs?filter=all&per_page=100`
      ],
      { encoding: "utf-8" }
    )
  );
  const submit = await planRuntimeSubmission(
    target,
    expected,
    before,
    history,
    Number(process.env.GITHUB_RUN_ATTEMPT),
    process.env.SUBMIT_JOB ?? ""
  );
  assert.ok(process.env.GITHUB_OUTPUT !== undefined);
  await appendFile(process.env.GITHUB_OUTPUT, `submit=${submit}\n`);
};

const submitRuntime = async () => {
  checkPublisher();
  const { target, expected, before, file } = runtimeSelection();
  assert.deepEqual(await planRuntime(target, expected), before);
  assert.equal(before.exists, false);
  assert.equal(
    execFileSync("pnpm", ["--version"], {
      cwd: path.dirname(file),
      encoding: "utf-8"
    }).trim(),
    "12.28.0"
  );
  checkMain();
  execFileSync("pnpm", [...publishArgs(file), "--provenance"], {
    cwd: path.dirname(file),
    stdio: "inherit"
  });
};

const checkModule = async () => {
  const { target, expected, before } = runtimeSelection();
  assert.equal(await signedRuntime(target, expected), expected);
  await waitFor(
    target.name,
    async () => {
      const state = await reconciledRuntimeState(target, expected, before);
      return state.tags[tag] === runtimeVersion
        ? (true as const)
        : "waiting for Lean tag";
    },
    tagWaitMs
  );
};

const promoteModule = async () => {
  checkPublisher();
  const { target, expected, before } = runtimeSelection();
  const { tags: current } = await reconciledRuntimeState(
    target,
    expected,
    before
  );
  assert.equal(current[tag], runtimeVersion);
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
        const { tags: updated } = await reconciledRuntimeState(
          target,
          expected,
          before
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
};

export const checkRuntimePromotion = async (
  target: RuntimePackage,
  expected: string,
  before: RuntimeState
) => {
  const { tags } = await reconciledRuntimeState(target, expected, before);
  assert.equal(tags[tag], runtimeVersion);
  assert.equal(tags.latest, runtimeVersion);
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
      const artifacts = await prepare();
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
      if (process.env.PUBLISH_RUNTIME === "true") {
        const packages = await Array.fromAsync(
          artifacts,
          async ({ target, file, expected }) => {
            const before = await planRuntime(target, expected);
            if (before.exists) {
              assert.equal(await signedRuntime(target, expected), expected);
            }
            return {
              packageName: target.name,
              artifact: path.basename(path.dirname(file)),
              expected,
              before
            };
          }
        );
        const [integration, ...dependencies] = packages;
        await appendFile(
          process.env.GITHUB_OUTPUT,
          `dependencies=${JSON.stringify(dependencies)}\nintegration=${JSON.stringify([integration])}\n`
        );
      }
      if (process.env.PUBLISH_RUNTIME === "false") {
        assert.ok(process.env.RUNNER_TEMP !== undefined);
        const folder = path.join(process.env.RUNNER_TEMP, "clients");
        const files = await readdir(folder);
        assert.deepEqual(
          files.toSorted(),
          scopedClients.map(clientFilename).toSorted()
        );
        subjects.push(
          ...(await Promise.all(
            scopedClients.map(async (name) => {
              const file = path.join(folder, clientFilename(name));
              inspectClient(file);
              return subject(
                name,
                clientVersion(name),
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
    case "plan-submission": {
      await planSubmission();
      break;
    }
    case "submit": {
      await submitRuntime();
      break;
    }
    case "check-module": {
      await checkModule();
      break;
    }
    case "promote-module": {
      await promoteModule();
      break;
    }
    case "check-promotion": {
      const { target, expected, before } = runtimeSelection();
      await checkRuntimePromotion(target, expected, before);
      break;
    }
    case "check": {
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
      throw new Error(
        "Expected source, prepare, plan-submission, submit, check-module, promote-module, check-promotion, or check"
      );
    }
  }
}
