import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import timers from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import cli from "../../apps/cli/package.json" with { type: "json" };
import mcp from "../../apps/mcp/package.json" with { type: "json" };
import plugin from "../../package.json" with { type: "json" };
import { leanBaseVersion } from "../../packages/runtime/src/lean-version.ts";
import { assertNewer, releaseVersion } from "../../scripts/release-version.ts";

const workspaceClients = [cli, mcp, plugin];
assert.deepEqual(
  workspaceClients.map(({ name }) => name),
  ["@lean-plugin/cli", "@lean-plugin/mcp", "lean-plugin"]
);
export const clients = workspaceClients.map(({ name }) => name);
export const scopedClients = [cli.name, mcp.name];
export const clientManifest = (name: string) => {
  const manifest = workspaceClients.find((entry) => entry.name === name);
  assert.ok(manifest !== undefined, `Unknown client package ${name}`);
  return manifest;
};
export const clientVersion = (name: string) => clientManifest(name).version;
export const repository = "https://github.com/ririnto/lean-plugin";
export const registry = "https://registry.npmjs.org";
const predicateType = "https://slsa.dev/provenance/v1";

export const record = (value: unknown): Record<string, unknown> => {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value)
  );
  return Object.fromEntries(Object.entries(value));
};

const records = (value: unknown) => {
  assert.ok(Array.isArray(value));
  return value.map(record);
};

export const get = async (endpoint: string) =>
  await fetch(endpoint, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000)
  });

export const tagWaitMs = 5 * 60_000;

export const waitFor = async <T extends object | true>(
  description: string,
  read: (deadline: number) => Promise<T | string>,
  timeoutMs = 20 * 60_000,
  start = performance.now()
): Promise<T> => {
  const deadline = start + timeoutMs;
  const elapsed = () => Math.floor((performance.now() - start) / 1000);
  assert.ok(
    performance.now() < deadline,
    `Could not confirm ${description} after ${elapsed()}s. Reconcile npm before retrying.`
  );
  const poll = async (previous?: string): Promise<T> => {
    const result = await read(deadline);
    const remaining = deadline - performance.now();
    if (typeof result !== "string" && remaining >= 0) {
      return result;
    }
    const reason =
      typeof result === "string"
        ? result
        : (previous ?? "read exceeded deadline");
    if (remaining > 0) {
      if (reason !== previous) {
        console.error(
          `Waiting for ${description} after ${elapsed()}s (${reason})`
        );
      }
      await timers.setTimeout(Math.min(10_000, remaining));
    }
    if (performance.now() >= deadline) {
      throw new Error(
        `Could not confirm ${description} after ${elapsed()}s (${reason}). Reconcile npm before retrying.`
      );
    }
    return await poll(reason);
  };
  return await poll();
};

export const installRegistryPackage = async (
  cwd: string,
  {
    name,
    version,
    integrity
  }: { name: string; version: string; integrity: string },
  start?: number,
  options: string[] = [],
  missingOptional?: () => Promise<boolean>
) => {
  const manifest = {
    [missingOptional === undefined ? "dependencies" : "optionalDependencies"]: {
      [name]: version
    }
  };
  await writeFile(path.join(cwd, "package.json"), JSON.stringify(manifest));
  const flags = [
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `--registry=${registry}`,
    ...options
  ];
  if (start === undefined) {
    childProcess.execFileSync("npm", ["install", ...flags], {
      cwd,
      stdio: "inherit"
    });
  } else {
    const exact = `${name}@${version}`;
    await waitFor(
      `${exact} installation`,
      async (deadline) => {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) {
          return "installation deadline reached";
        }
        const result = childProcess.spawnSync(
          "npm",
          [
            "install",
            "--package-lock-only",
            "--prefer-online",
            "--fetch-retries=0",
            "--json",
            ...flags
          ],
          { cwd, encoding: "utf-8", timeout: Math.min(60_000, remaining) }
        );
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        if (result.status !== 0) {
          assert.deepEqual(await readdir(cwd), ["package.json"]);
          const failure = `npm failed to resolve ${exact}`;
          let error: unknown;
          try {
            ({ error } = record(JSON.parse(result.stdout)));
          } catch (error_) {
            throw new Error(failure, { cause: error_ });
          }
          assert.equal(result.status, 1, failure);
          assert.partialDeepStrictEqual(
            error,
            {
              code: "ETARGET",
              summary: `No matching version found for ${exact}.`
            },
            failure
          );
          return "npm returned ETARGET for the tested version";
        }
        const lockfile = path.join(cwd, "package-lock.json");
        const packages = record(
          record(JSON.parse(await readFile(lockfile, "utf-8"))).packages
        );
        assert.deepEqual(packages[""], manifest);
        const key = `node_modules/${name}`;
        if (missingOptional !== undefined && !Object.hasOwn(packages, key)) {
          assert.deepEqual(Object.keys(packages), [""]);
          assert.ok(
            await missingOptional(),
            `npm omitted the available platform ${name}`
          );
          // npm can resolve from its existing lock, so retry without the empty lock.
          await unlink(lockfile);
          return "platform version missing from npm install metadata";
        }
        assert.partialDeepStrictEqual(packages[key], {
          version,
          resolved: `${registry}/${name}/-/${path.basename(name)}-${version}.tgz`,
          integrity
        });
        return true as const;
      },
      undefined,
      start
    );
    childProcess.execFileSync("npm", ["ci", "--fetch-retries=0", ...flags], {
      cwd,
      stdio: "inherit"
    });
  }
  const installed = await readFile(
    path.join(cwd, "node_modules", name, "package.json"),
    "utf-8"
  );
  assert.partialDeepStrictEqual(JSON.parse(installed), { name, version });
};

export const auditSignatures = (cwd: string): unknown =>
  JSON.parse(
    childProcess.execFileSync(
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

export const provenanceUrl = (
  name: string,
  version: string,
  metadata: unknown
) => {
  const url = `${registry}/-/npm/v1/attestations/${name.replace("/", "%2f")}@${version}`;
  assert.partialDeepStrictEqual(metadata, {
    url,
    provenance: { predicateType }
  });
  return url;
};

export const checkArtifacts = async (
  version: string,
  metadata: unknown,
  tarball: string,
  bytes: Buffer,
  name: string
) => {
  const url = provenanceUrl(name, version, metadata);
  const download = await get(tarball);
  if (download.status === 404) {
    return "tarball returned 404";
  }
  assert.equal(download.status, 200);
  assert.ok(
    bytes.equals(Buffer.from(await download.arrayBuffer())),
    "Registry tarball differs from CI"
  );
  const proof = await readProvenance(url);
  return typeof proof === "string" ? proof : (true as const);
};

export const readProvenance = async (url: string) => {
  const response = await get(url);
  if (response.status === 404) {
    await response.body?.cancel();
    return "provenance returned 404";
  }
  assert.equal(response.status, 200);
  const proofs = records(record(await response.json()).attestations);
  for (const proof of proofs) {
    const { payload } = record(record(proof.bundle).dsseEnvelope);
    assert.ok(typeof proof.predicateType === "string" && proof.predicateType);
    assert.ok(typeof payload === "string" && payload);
  }
  const provenance = proofs.filter(
    (proof) => proof.predicateType === predicateType
  );
  assert.equal(provenance.length, 1, "Expected one npm provenance attestation");
  return record(provenance[0].bundle);
};

export const previewVersion = "4.38.0-0.alpha.20261209.1";
const checkLatest = (
  tags: Record<string, unknown>,
  versions: Record<string, unknown>,
  toolsTag: string,
  version: string,
  integrity: string | undefined,
  name: string
) => {
  if (tags.latest === undefined) {
    assert.ok(clients.includes(name));
    assert.deepEqual(tags, {
      [toolsTag]: integrity === undefined ? previewVersion : version
    });
    assert.deepEqual(
      Object.keys(versions)
        .filter((item) => item !== "0.0.0-stage")
        .toSorted(),
      (integrity === undefined
        ? [previewVersion]
        : [previewVersion, version]
      ).toSorted()
    );
  } else {
    assert.ok(
      typeof tags.latest === "string" && Object.hasOwn(versions, tags.latest)
    );
  }
};

export const checkRegistry = (
  tag: string,
  metadata: unknown,
  tags: Record<string, unknown>,
  integrity: string | undefined,
  name: string
) => {
  const { version, toolsTag } = releaseVersion(tag);
  const pkg = record(metadata);
  const versions = record(pkg.versions);
  assert.equal(pkg.name, name);
  assert.deepEqual(tags, pkg["dist-tags"], "Inconsistent npm dist-tags");
  if (integrity === undefined) {
    assert.ok(!Object.hasOwn(versions, version), "Version already exists");
  } else {
    assert.equal(tags[toolsTag], version, "Expected the permanent Lean tag");
    assert.partialDeepStrictEqual(versions[version], {
      name,
      version,
      dist: { integrity }
    });
  }

  checkLatest(tags, versions, toolsTag, version, integrity, name);
  const lean = tags[toolsTag];
  assert.ok(
    lean === undefined ||
      (typeof lean === "string" && Object.hasOwn(versions, lean))
  );
  if (
    integrity === undefined &&
    tags.latest !== undefined &&
    (lean !== undefined ||
      (typeof tags.latest === "string" &&
        tags.latest.startsWith(`${leanBaseVersion}-`)))
  ) {
    assert.equal(lean, tags.latest, "Incomplete prior Lean release");
  }
  for (const [prior, info] of Object.entries(versions)) {
    assert.partialDeepStrictEqual(info, { name, version: prior });
    if (prior === "0.0.0-stage") {
      assert.partialDeepStrictEqual(info, { stub: true });
      assert.ok(!Object.values(tags).includes(prior));
    } else if (prior !== previewVersion && prior !== version) {
      const match =
        /^(?<base>(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-(?<date>\d+\.\d+\.\d+)\.(?<sequence>\d+)$/u.exec(
          prior
        );
      assert.ok(match?.groups, `Unknown npm version ${prior}`);
      const { base, date, sequence } = match.groups;
      if (prior === lean) {
        assert.equal(base, leanBaseVersion);
      } else {
        const parts = leanBaseVersion.split(".").map(BigInt);
        for (const [index, part] of base.split(".").map(BigInt).entries()) {
          assert.ok(part <= parts[index], "Refusing a Lean version rollback");
          if (part < parts[index]) {
            break;
          }
        }
      }
      assertNewer(tag, `${date}-${sequence}`);
    }
  }
  return tags;
};

export const promotionState = (
  current: Record<string, unknown>,
  verified: Record<string, unknown>,
  version: string
) => {
  assert.ok(
    isDeepStrictEqual(current, verified) ||
      isDeepStrictEqual(current, { ...verified, latest: version }),
    "Unexpected concurrent promotion state"
  );
  return current;
};

export const submissionAttempt = (
  history: unknown,
  stepName: string,
  current: number,
  jobName: string
) => {
  assert.ok(stepName && jobName);
  const jobs = records(history)
    .flatMap((page) => records(page.jobs))
    .filter((job) => job.name === jobName);
  assert.ok(Number.isSafeInteger(current) && current > 0);
  let submitted: number | undefined;
  const attempts = jobs.map((job) => job.run_attempt);
  assert.ok(
    attempts.every(
      (attempt) =>
        typeof attempt === "number" &&
        Number.isSafeInteger(attempt) &&
        attempt > 0 &&
        attempt <= current
    ),
    "Invalid publish job history"
  );
  assert.equal(
    new Set(attempts).size,
    attempts.length,
    "Duplicate publish job"
  );
  const previous = jobs.filter(
    (job) => typeof job.run_attempt === "number" && job.run_attempt < current
  );
  assert.ok(
    current === 1 || previous.length > 0,
    "Missing publish job history"
  );
  for (const prior of previous) {
    const attempt = prior.run_attempt;
    assert.ok(typeof attempt === "number");
    const neverStarted =
      prior.conclusion === "cancelled" &&
      (prior.runner_id === null || prior.runner_id === 0) &&
      Array.isArray(prior.steps) &&
      prior.steps.length === 0;
    if (prior.conclusion !== "skipped" && !neverStarted) {
      assert.ok(
        typeof prior.conclusion === "string" &&
          ["success", "failure", "cancelled", "timed_out"].includes(
            prior.conclusion
          ),
        "Unknown publish job result"
      );
      const step = records(prior.steps).filter(
        (entry) => entry.name === stepName
      );
      assert.equal(step.length, 1, "Unknown submission state");
      if (step[0].conclusion !== "skipped") {
        assert.ok(
          typeof step[0].conclusion === "string" &&
            ["success", "failure", "cancelled"].includes(step[0].conclusion),
          "Unknown submission result"
        );
        assert.equal(submitted, undefined, "Multiple submission attempts");
        submitted = attempt;
      }
    }
  }
  return submitted ?? current;
};

export const verifiedProvenance = (
  audit: unknown,
  packageName: string,
  version: string,
  sha512: string,
  location = `node_modules/${packageName}`
) => {
  const report = record(audit);
  assert.deepEqual(report.invalid, []);
  assert.deepEqual(report.missing, []);
  const proofs = records(report.verified)
    .filter(
      (entry) =>
        entry.registry === "https://registry.npmjs.org/" &&
        entry.name === packageName &&
        entry.version === version &&
        entry.location === location
    )
    .flatMap((entry) => records(entry.attestationBundles))
    .filter((proof) => proof.predicateType === predicateType);
  assert.equal(
    proofs.length,
    1,
    "Expected one verified npm provenance attestation"
  );
  const bundle = record(proofs[0].bundle);
  const statement = provenanceStatement(bundle, packageName, version, sha512);
  const { rawBytes } = record(record(bundle.verificationMaterial).certificate);
  assert.ok(typeof rawBytes === "string");
  return { statement, certificate: Buffer.from(rawBytes, "base64") };
};

export const provenanceStatement = (
  bundle: Record<string, unknown>,
  packageName: string,
  version: string,
  sha512: string
) => {
  const { payload } = record(bundle.dsseEnvelope);
  assert.ok(typeof payload === "string");
  const bytes = Buffer.from(payload, "base64");
  assert.ok(bytes.toString("base64") === payload, "Invalid provenance payload");
  const statement = record(JSON.parse(bytes.toString()));
  assert.deepEqual(statement.subject, [
    {
      name: `pkg:npm/${packageName.replace("@", "%40")}@${version}`,
      digest: { sha512 }
    }
  ]);
  return statement;
};

export const checkProvenance = (
  audit: unknown,
  tag: string,
  sha512: string,
  commit: string,
  run: string,
  attempt: string,
  name: string,
  source: "main" | "tag" = "tag"
) => {
  assert.ok(clients.includes(name));
  const version =
    source === "main" ? clientVersion(name) : releaseVersion(tag).version;
  const ref = source === "main" ? "refs/heads/main" : `refs/tags/${tag}`;
  const event = source === "main" ? "workflow_dispatch" : "push";
  const { statement, certificate } = verifiedProvenance(
    audit,
    name,
    version,
    sha512
  );
  assert.partialDeepStrictEqual(statement, {
    _type: "https://in-toto.io/Statement/v1",
    predicateType,
    predicate: {
      buildDefinition: {
        internalParameters: { github: { event_name: event } },
        externalParameters: {
          workflow: {
            repository,
            ref,
            path: ".github/workflows/publish.yaml"
          }
        },
        resolvedDependencies: [
          {
            uri: `git+${repository}@${ref}`,
            digest: { gitCommit: commit }
          }
        ]
      },
      runDetails: {
        metadata: {
          invocationId: `${repository}/actions/runs/${run}/attempts/${attempt}`
        }
      }
    }
  });
  return certificate;
};
