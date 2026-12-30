import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import timers from "node:timers/promises";
import { zstdCompressSync } from "node:zlib";

import {
  clients,
  installRegistryPackage,
  registry,
  repository
} from "../.github/scripts/release-state.ts";
import {
  checkRun,
  checkRuntimeJobs,
  checkRuntimeManifest,
  checkRuntimePromotion,
  planRuntime,
  planRuntimeSubmission,
  installRuntime,
  runtimeArchive,
  runtimeState
} from "../.github/scripts/runtime-release.ts";
import type { RuntimePackage } from "../packages/runtime/src/lean-version.ts";
import {
  commonPackages,
  hostPlatform,
  leanBaseVersion,
  leanPlatforms,
  runtimePackage,
  runtimeParts,
  runtimeManifest,
  platformDependencies,
  runtimeVersion
} from "../packages/runtime/src/lean-version.ts";

await test(
  "the official release installer drains padded GNU tar input and rejects truncated Zstd",
  { skip: process.platform !== "linux" },
  async () => {
    assert.ok(hostPlatform);
    const name = `${hostPlatform.release}.tar.zst`;
    const pin = await readFile("lean-toolchain", "utf-8");
    const [, tag] = pin.trim().split(":");
    await using fixture = await mkdtempDisposable(
      path.join(tmpdir(), "lean-asset-")
    );
    const root = fixture.path;
    await writeFile(
      path.join(root, "gh"),
      '#!/bin/sh\nprintf "%s\\n" "$RELEASE"\n',
      { mode: 0o755 }
    );
    await writeFile(
      path.join(root, "curl"),
      '#!/bin/sh\ncp "$INPUT" "$RUNNER_TEMP/$ASSET"\n',
      { mode: 0o755 }
    );
    const tar = execFileSync("tar", [
      "-C",
      "packages/runtime",
      "-cf",
      "-",
      "src/lean-version.ts"
    ]);
    const padded = zstdCompressSync(
      Buffer.concat([tar, Buffer.alloc(1024 * 1024)])
    );
    const assetURL = `https://github.com/leanprover/lean4/releases/download/${tag}/${name}`;
    const install = async (data: Buffer, url = assetURL) => {
      await using directory = await mkdtempDisposable(
        path.join(root, "runner-")
      );
      const input = path.join(directory.path, "input");
      await writeFile(input, data);
      const asset = {
        name,
        state: "uploaded",
        size: data.length,
        digest: `sha256:${hash("sha256", data)}`,
        browser_download_url: url
      };
      const result = spawnSync(
        process.execPath,
        [".github/scripts/install-lean.ts"],
        {
          encoding: "utf-8",
          timeout: 10_000,
          env: {
            PATH: `${root}:/usr/bin:/bin`,
            RUNNER_TEMP: directory.path,
            ASSET: name,
            INPUT: input,
            RELEASE: JSON.stringify({
              tag_name: tag,
              draft: false,
              assets: [asset]
            })
          }
        }
      );
      assert.ifError(result.error);
      if (result.status === 0) {
        assert.deepEqual(
          await readFile(path.join(directory.path, "lean/lean-version.ts")),
          await readFile("packages/runtime/src/lean-version.ts")
        );
      }
      return result.status;
    };
    assert.equal(await install(padded), 0);
    assert.equal(await install(padded.subarray(0, -1)), 1);
    assert.equal(
      await install(padded, assetURL.replace("/lean4/", "/lean4-nightly/")),
      1
    );
  }
);

await test("only successful main builds of the exact revision can supply release artifacts", () => {
  const commit = "c".repeat(40);
  const run = {
    event: "push",
    path: ".github/workflows/check.yaml",
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: commit,
    head_repository: { full_name: "ririnto/lean-plugin" }
  };
  checkRun(run, commit);
  for (const change of [
    { event: "pull_request" },
    { path: ".github/workflows/other.yaml" },
    { head_repository: { full_name: "owner/fork" } },
    { head_sha: "b".repeat(40) },
    { head_branch: "test" },
    { conclusion: "failure" },
    { status: "in_progress" }
  ]) {
    assert.throws(() => {
      checkRun({ ...run, ...change }, commit);
    });
  }
});

await test("native packages identify their target and module archive without dependencies", () => {
  for (const target of leanPlatforms) {
    const manifest = {
      name: target.name,
      version: runtimeVersion,
      os: [target.os],
      cpu: [target.cpu],
      leanModulesSha512: "a".repeat(128),
      ...(target.os === "linux" && { libc: ["glibc"] }),
      license: "SEE LICENSE IN LICENSES",
      repository: { type: "git", url: `git+${repository}.git` }
    };
    checkRuntimeManifest(manifest, target);
    for (const change of [
      { name: "@lean-plugin/mcp" },
      { version: "0.0.1" },
      { os: [] },
      { cpu: [] },
      { libc: ["musl"] },
      { license: "MIT" },
      { repository: undefined },
      { scripts: { postinstall: "exit 0" } },
      { bin: {} },
      { dependencies: {} },
      { leanModulesSha512: undefined },
      { leanModulesSha512: "invalid" },
      { dependencies: { [runtimePackage.name]: runtimeVersion } },
      { optionalDependencies: {} },
      { publishConfig: {} }
    ]) {
      assert.throws(() => {
        checkRuntimeManifest({ ...manifest, ...change }, target);
      });
    }
  }
});

await test("the runtime requires both module packages and selects the native package by platform", () => {
  const manifest = {
    ...runtimeManifest(runtimePackage),
    license: "SEE LICENSE IN LICENSES",
    repository: { type: "git", url: `git+${repository}.git` }
  };
  checkRuntimeManifest(manifest, runtimePackage);
  assert.ok("dependencies" in manifest);
  assert.deepEqual(manifest.dependencies, {
    "@lean-plugin/runtime.part1": runtimeVersion,
    "@lean-plugin/runtime.part2": runtimeVersion
  });
  for (const change of [
    { name: leanPlatforms[0].name },
    { version: "0.0.1" },
    { os: ["linux"] },
    { cpu: ["arm64"] },
    { libc: ["glibc"] },
    { scripts: { install: "exit 0" } },
    { dependencies: undefined },
    { dependencies: { [runtimeParts[0].name]: runtimeVersion } },
    {
      dependencies: {
        ...manifest.dependencies,
        [runtimeParts[1].name]: `^${runtimeVersion}`
      }
    },
    { dependencies: { other: runtimeVersion } },
    { bin: { lean: "dist/other.js" } },
    {
      optionalDependencies: {
        ...platformDependencies,
        [leanPlatforms[0].name]: `^${runtimeVersion}`
      }
    },
    { optionalDependencies: {} }
  ]) {
    assert.throws(() => {
      checkRuntimeManifest({ ...manifest, ...change }, runtimePackage);
    });
  }
});

await test("module archives carry data without scripts, commands or dependencies", () => {
  for (const target of runtimeParts) {
    const manifest = {
      name: target.name,
      version: runtimeVersion,
      license: "SEE LICENSE IN LICENSES",
      repository: { type: "git", url: `git+${repository}.git` }
    };
    checkRuntimeManifest(manifest, target);
    for (const change of [
      { name: runtimePackage.name },
      { version: "0.0.1" },
      { scripts: { install: "exit 0" } },
      { bin: { lean: "bin/lean" } },
      { dependencies: { [runtimePackage.name]: runtimeVersion } },
      { optionalDependencies: platformDependencies },
      { os: ["linux"] },
      { leanModulesSha512: "a".repeat(128) }
    ]) {
      assert.throws(() => {
        checkRuntimeManifest({ ...manifest, ...change }, target);
      });
    }
  }
});

await test("runtime release distinguishes the initial target check, a partial promotion, and a newer release", () => {
  const [target] = leanPlatforms;
  const tag = `lean-${leanBaseVersion}`;
  const stub = { name: target.name, version: "0.0.0-stage", stub: true };
  const start = {
    name: target.name,
    versions: { [stub.version]: stub, "4.37.0-nightly-2026-11-12": {} },
    "dist-tags": { latest: "4.37.0-nightly-2026-11-12" }
  };
  assert.deepEqual(runtimeState(start, target), {
    tags: start["dist-tags"],
    exists: false
  });
  for (const change of [
    { stub: false },
    { name: leanPlatforms[1].name },
    { version: "4.37.0-nightly-2026-11-12" }
  ]) {
    assert.throws(() =>
      runtimeState(
        {
          ...start,
          versions: {
            ...start.versions,
            [stub.version]: { ...stub, ...change }
          }
        },
        target
      )
    );
  }
  for (const key of ["latest", tag, "other"]) {
    assert.throws(() =>
      runtimeState(
        {
          ...start,
          "dist-tags": {
            latest: "4.37.0-nightly-2026-11-12",
            [key]: stub.version
          }
        },
        target
      )
    );
  }
  for (const latest of ["4.37.0-nightly-2026-11-12", runtimeVersion]) {
    const tags = { latest, [tag]: runtimeVersion };
    assert.deepEqual(
      runtimeState(
        {
          ...start,
          versions: { ...start.versions, [runtimeVersion]: {} },
          "dist-tags": tags
        },
        target
      ),
      { tags, exists: true }
    );
  }
  const historical = "4.38.0-rc1.1";
  assert.deepEqual(
    runtimeState(
      { ...start, versions: { ...start.versions, [historical]: {} } },
      target
    ),
    { tags: start["dist-tags"], exists: false }
  );
  for (const previous of [
    "999.0.0-nightly-2026-12-09",
    "4.38.0-rc3.1",
    `${runtimeVersion}.1`,
    "invalid"
  ]) {
    assert.throws(() =>
      runtimeState(
        { ...start, versions: { ...start.versions, [previous]: {} } },
        target
      )
    );
  }
  assert.throws(() =>
    runtimeState({ ...start, "dist-tags": { latest: runtimeVersion } }, target)
  );
  assert.throws(() =>
    runtimeState({ ...start, name: leanPlatforms[1].name }, target)
  );
});

await test("the first direct publish can replace npm's sole stub or wait for latest promotion", () => {
  const tag = `lean-${leanBaseVersion}`;
  for (const target of [...commonPackages, ...leanPlatforms]) {
    const { name } = target;
    const stub = { name, version: "0.0.0-stage", stub: true };
    const before = { latest: stub.version };
    const start = {
      name,
      versions: { [stub.version]: stub },
      "dist-tags": before
    };
    assert.deepEqual(runtimeState(start, target), {
      tags: before,
      exists: false
    });
    assert.deepEqual(runtimeState(start, target, before), {
      tags: before,
      exists: false
    });
    const versions = {
      ...start.versions,
      [runtimeVersion]: { name, version: runtimeVersion }
    };
    for (const latest of [stub.version, runtimeVersion]) {
      const tags = { latest, [tag]: runtimeVersion };
      const published = { name, versions, "dist-tags": tags };
      assert.deepEqual(runtimeState(published, target, before), {
        tags,
        exists: true
      });
      assert.deepEqual(runtimeState(published, target, tags), {
        tags,
        exists: true
      });
      assert.throws(() =>
        runtimeState(
          {
            ...published,
            "dist-tags": { ...tags, other: runtimeVersion }
          },
          target,
          before
        )
      );
    }
    for (const change of [
      { versions: { [stub.version]: { ...stub, stub: false } } },
      { versions: { ...start.versions, "4.37.0-nightly-2026-11-12": {} } },
      { "dist-tags": { ...before, [tag]: stub.version } },
      { "dist-tags": { ...before, next: stub.version } },
      { versions, "dist-tags": { latest: runtimeVersion } }
    ]) {
      assert.throws(() =>
        runtimeState({ ...start, ...change }, target, before)
      );
    }
    const prior = "4.37.0-nightly-2026-11-12";
    assert.throws(() =>
      runtimeState(
        {
          name,
          versions: { ...versions, [prior]: {} },
          "dist-tags": { latest: runtimeVersion, [tag]: runtimeVersion }
        },
        target,
        { latest: prior }
      )
    );
  }
});

await test("all first runtime publications can await latest only under the permanent Lean tag", () => {
  const tag = `lean-${leanBaseVersion}`;
  const tags = { [tag]: runtimeVersion };
  const first = {
    name: runtimePackage.name,
    versions: { [runtimeVersion]: {} },
    "dist-tags": tags
  };
  assert.deepEqual(runtimeState(first, runtimePackage), { tags, exists: true });
  for (const change of [
    { "dist-tags": {} },
    { "dist-tags": { ...tags, next: runtimeVersion } },
    { versions: { ...first.versions, "4.37.0-nightly-2026-11-12": {} } }
  ]) {
    assert.throws(() => runtimeState({ ...first, ...change }, runtimePackage));
  }
  for (const platform of leanPlatforms) {
    assert.deepEqual(
      runtimeState({ ...first, name: platform.name }, platform),
      { tags, exists: true }
    );
  }
});

const [part] = runtimeParts;
const exact = `${registry}/${part.name}/${runtimeVersion}`;
const metadata = `${registry}/${part.name.replace("/", "%2f")}`;
const tarball = `${registry}/${part.name}/-/runtime.part1-${runtimeVersion}.tgz`;
const archiveBytes = Buffer.from("modules");
const integrity = `sha512-${hash("sha512", archiveBytes, "base64")}`;
const published = {
  ...runtimeManifest(part),
  license: "SEE LICENSE IN LICENSES",
  repository: { type: "git", url: `git+${repository}.git` },
  dist: { tarball, integrity }
};
const permanentTag = `lean-${leanBaseVersion}`;
const releaseTags = { [permanentTag]: runtimeVersion };
const available = {
  name: part.name,
  versions: { [runtimeVersion]: published },
  "dist-tags": releaseTags
};
const stub = {
  name: part.name,
  versions: {
    "0.0.0-stage": { name: part.name, version: "0.0.0-stage", stub: true }
  },
  "dist-tags": { latest: "0.0.0-stage" }
};

const predicateType = "https://slsa.dev/provenance/v1";
const attestations = {
  url: `${registry}/-/npm/v1/attestations/${part.name.replace("/", "%2f")}@${runtimeVersion}`,
  provenance: { predicateType }
};
const signed = { ...published, dist: { ...published.dist, attestations } };
const statement = {
  _type: "https://in-toto.io/Statement/v1",
  predicateType,
  subject: [
    {
      name: `pkg:npm/${part.name.replace("@", "%40")}@${runtimeVersion}`,
      digest: { sha512: hash("sha512", archiveBytes) }
    }
  ],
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
};
const proof = (value: unknown = statement) => {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64");
  return Response.json({
    attestations: [{ predicateType, bundle: { dsseEnvelope: { payload } } }]
  });
};

const useClock = (context: TestContext) => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  context.mock.method(timers, "setTimeout", (ms: number) => {
    now += ms;
  });
};

const unavailable = (
  name: string,
  code = "ETARGET",
  version = runtimeVersion
) => ({
  status: 1,
  signal: null,
  stdout: JSON.stringify({
    error: {
      code,
      summary: `No matching version found for ${name}@${version}.`
    }
  })
});

const writeLock = (cwd: string, name: string, entry?: unknown) => {
  const root: unknown = JSON.parse(
    readFileSync(path.join(cwd, "package.json"), "utf-8")
  );
  const packages = {
    "": root,
    ...(entry !== undefined && { [`node_modules/${name}`]: entry })
  };
  writeFileSync(
    path.join(cwd, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages })
  );
  return { status: 0, signal: null, stdout: "{}" };
};

const installInTemp = async (target: RuntimePackage) => {
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "audit-")
  );
  await installRuntime(directory.path, target, integrity, 0);
};

const mockInstall = (
  context: TestContext,
  name: string,
  version = runtimeVersion
) =>
  context.mock.method(
    childProcess,
    "execFileSync",
    (cmd: string, args: string[], { cwd }: { cwd: string }) => {
      assert.equal(cmd, "npm");
      assert.equal(args[0], "ci");
      assert.ok(
        args.includes("--ignore-scripts") && args.includes("--fetch-retries=0")
      );
      assert.ok(existsSync(path.join(cwd, "package-lock.json")));
      const directory = path.join(cwd, "node_modules", name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify({ name, version })
      );
    }
  );

const locked = { version: runtimeVersion, resolved: tarball, integrity };

await test("npm resolution retries without a partial lock and respects the remaining archive deadline", async (context) => {
  useClock(context);
  const ci = mockInstall(context, part.name);
  let attempts = 0;
  const call = context.mock.method(
    childProcess,
    "spawnSync",
    (
      cmd: string,
      args: string[],
      { cwd, timeout }: { cwd: string; timeout: number }
    ) => {
      assert.equal(cmd, "npm");
      assert.equal(args[0], "install");
      assert.equal(timeout, Math.min(60_000, 1_200_000 - performance.now()));
      assert.ok(
        args.includes("--package-lock-only") &&
          args.includes("--prefer-online") &&
          args.includes("--ignore-scripts") &&
          args.includes("--fetch-retries=0")
      );
      assert.ok(!existsSync(path.join(cwd, "package-lock.json")));
      attempts += 1;
      return attempts === 2
        ? writeLock(cwd, part.name, locked)
        : unavailable(part.name);
    }
  );
  await timers.setTimeout(980_000);
  await installInTemp(part);
  assert.equal(performance.now(), 990_000);
  assert.equal(call.mock.callCount(), 2);
  await assert.rejects(installInTemp(part), /1200s .*ETARGET/u);
  assert.equal(performance.now(), 1_200_000);
  await assert.rejects(installInTemp(part), /1200s/u);
  assert.equal(call.mock.callCount(), 23);
  assert.equal(ci.mock.callCount(), 1);
});

await test("unrelated npm errors, partial locks and wrong resolved bytes are terminal", async (context) => {
  useClock(context);
  const ci = mockInstall(context, part.name);
  const attempts = [
    () => unavailable(runtimePackage.name),
    () => unavailable(part.name, "ETARGET", "0.0.0-stage"),
    () => unavailable(part.name, "E401"),
    () => unavailable(part.name, "EINTEGRITY"),
    (cwd: string) => {
      writeLock(cwd, part.name);
      return unavailable(part.name);
    },
    (cwd: string) => writeLock(cwd, part.name),
    (cwd: string) =>
      writeLock(cwd, part.name, { ...locked, integrity: "wrong" }),
    (cwd: string) =>
      writeLock(cwd, part.name, { ...locked, version: "0.0.0-stage" }),
    (cwd: string) => writeLock(cwd, part.name, { ...locked, resolved: exact })
  ];
  let index = 0;
  context.mock.method(
    childProcess,
    "spawnSync",
    (_cmd: string, _args: string[], { cwd }: { cwd: string }) => {
      const attempt = attempts[index];
      index += 1;
      return attempt(cwd);
    }
  );
  await Array.fromAsync(attempts, async () => {
    await assert.rejects(installInTemp(part));
  });
  assert.equal(index, attempts.length);
  assert.equal(ci.mock.callCount(), 0);
  assert.equal(performance.now(), 0);
});

await test("a silent platform omission only waits for a confirmed missing install version", async (context) => {
  useClock(context);
  const [target] = leanPlatforms;
  const { name } = target;
  const resolved = `${registry}/${name}/-/${path.basename(name)}-${runtimeVersion}.tgz`;
  const ci = mockInstall(context, name);
  const pending = {
    ...stub,
    name,
    versions: { "0.0.0-stage": { name, version: "0.0.0-stage", stub: true } }
  };
  const current = {
    name,
    versions: {
      [runtimeVersion]: {
        name,
        version: runtimeVersion,
        dist: { integrity, tarball: resolved }
      }
    },
    "dist-tags": releaseTags
  };
  let installable = false;
  let installMetadata: unknown = pending;
  context.mock.method(globalThis, "fetch", (url: string, opts: RequestInit) => {
    assert.equal(url, `${registry}/${name.replace("/", "%2f")}`);
    assert.equal(opts.method ?? "GET", "GET");
    assert.equal(opts.redirect, "error");
    const headers = new Headers(opts.headers);
    assert.equal(headers.get("accept"), "application/json");
    assert.equal(headers.get("npm-command"), "install");
    return Response.json(installMetadata);
  });
  const call = context.mock.method(
    childProcess,
    "spawnSync",
    (_cmd: string, args: string[], { cwd }: { cwd: string }) => {
      assert.ok(args.includes("--include=optional"));
      assert.ok(!existsSync(path.join(cwd, "package-lock.json")));
      const entry = installable ? { ...locked, resolved } : undefined;
      installable = true;
      return writeLock(cwd, name, entry);
    }
  );
  await installInTemp(target);
  assert.equal(performance.now(), 10_000);
  installMetadata = current;
  installable = false;
  await assert.rejects(
    installInTemp(target),
    /omitted the available platform/u
  );
  installMetadata = { ...pending, "dist-tags": { latest: runtimeVersion } };
  installable = false;
  await assert.rejects(installInTemp(target));
  assert.equal(call.mock.callCount(), 4);
  assert.equal(ci.mock.callCount(), 1);
  assert.equal(performance.now(), 10_000);
});

await test("client installs require the exact locked release and never retry npm ci", async (context) => {
  useClock(context);
  const [name] = clients;
  const version = "4.38.0-2026.12.14.10";
  const target = { name, version, integrity };
  let attempts = 0;
  context.mock.method(
    childProcess,
    "spawnSync",
    (_cmd: string, args: string[], { cwd }: { cwd: string }) => {
      assert.ok(!args.includes("--omit=optional"));
      assert.deepEqual(
        JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf-8")),
        { dependencies: { [name]: version } }
      );
      attempts += 1;
      return attempts === 1
        ? unavailable(name, "ETARGET", version)
        : writeLock(cwd, name, {
            version,
            integrity,
            resolved: `${registry}/${name}/-/${path.basename(name)}-${version}.tgz`
          });
    }
  );
  const ci = mockInstall(context, name, version);
  const run = async () => {
    await using directory = await mkdtempDisposable(
      path.join(tmpdir(), "client-audit-")
    );
    await installRegistryPackage(directory.path, target, 0);
  };
  await run();
  ci.mock.mockImplementationOnce(() => {
    throw new Error("npm ci failed");
  });
  await assert.rejects(run(), /npm ci failed/u);
  ci.mock.mockImplementationOnce(() => Buffer.alloc(0));
  await assert.rejects(run(), { code: "ENOENT" });
  assert.equal(ci.mock.callCount(), 3);
  assert.equal(attempts, 4);
  assert.equal(performance.now(), 10_000);
});

await test("a published runtime waits for the version, provenance and tarball without resubmitting", async (context) => {
  useClock(context);
  context.mock.method(
    globalThis,
    "fetch",
    (url: string, options: RequestInit) => {
      assert.equal(options.method ?? "GET", "GET");
      if (url === metadata) {
        return Response.json(available);
      }
      if (url === tarball) {
        return performance.now() < 977_000
          ? new Response(null, { status: 404 })
          : new Response(archiveBytes);
      }
      if (url === attestations.url) {
        return proof();
      }
      assert.equal(url, exact);
      if (performance.now() < 680_000) {
        return new Response(null, { status: 404 });
      }
      return Response.json(performance.now() < 700_000 ? published : signed);
    }
  );
  assert.deepEqual(await planRuntime(part, integrity), {
    exists: true,
    history: [],
    tags: releaseTags
  });
  const archive = await runtimeArchive(part, integrity);
  assert.equal(performance.now(), 980_000);
  assert.deepEqual(
    Buffer.from(await new Response(archive.body).arrayBuffer()),
    archiveBytes
  );
});

await test("a delayed npm proof shares the version deadline and downloads the runtime once", async (context) => {
  useClock(context);
  let downloads = 0;
  let readyAt = Infinity;
  context.mock.method(
    globalThis,
    "fetch",
    (url: string, options: RequestInit) => {
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.redirect, "error");
      if (url === exact) {
        return performance.now() < 600_000
          ? new Response(null, { status: 404 })
          : Response.json(signed);
      }
      if (url === attestations.url) {
        return performance.now() >= readyAt
          ? proof()
          : new Response(null, { status: 404 });
      }
      assert.equal(url, tarball);
      downloads += 1;
      return new Response(archiveBytes);
    }
  );
  await assert.rejects(
    runtimeArchive(part, integrity),
    /1200s .*provenance returned 404/u
  );
  assert.equal(performance.now(), 1_200_000);
  assert.equal(downloads, 0);
  const start = performance.now();
  readyAt = start + 977_000;
  const archive = await runtimeArchive(part, integrity);
  await archive.body.cancel();
  assert.equal(performance.now() - start, 980_000);
  assert.equal(downloads, 1);
});

await test("runtime provenance rejects wrong URLs, HTTP errors, invalid subjects and sources without retrying", async (context) => {
  const responses = [
    Response.json({
      ...signed,
      dist: { ...signed.dist, attestations: { ...attestations, url: tarball } }
    }),
    Response.json(signed),
    new Response(null, { status: 503 }),
    Response.json(signed),
    proof({ ...statement, subject: [] }),
    Response.json(signed),
    proof({ ...statement, predicate: {} }),
    Response.json(signed),
    proof(null)
  ];
  const pause = context.mock.method(timers, "setTimeout", () =>
    assert.fail("Unexpected retry")
  );
  const request = context.mock.method(globalThis, "fetch", (url: string) => {
    assert.ok(url === exact || url === attestations.url);
    const response = responses.shift();
    assert.ok(response);
    return response;
  });
  await assert.rejects(runtimeArchive(part, integrity));
  assert.equal(responses.length, 8);
  await assert.rejects(runtimeArchive(part, integrity), /503/u);
  await assert.rejects(runtimeArchive(part, integrity));
  await assert.rejects(runtimeArchive(part, integrity));
  await assert.rejects(runtimeArchive(part, integrity));
  assert.equal(responses.length, 0);
  assert.equal(request.mock.callCount(), 9);
  assert.equal(pause.mock.callCount(), 0);
});

await test("an exact version ahead of package metadata never permits a second upload", async (context) => {
  useClock(context);
  context.mock.method(globalThis, "fetch", (url: string) => {
    if (url === exact) {
      return Response.json(published);
    }
    assert.equal(url, metadata);
    return Response.json(
      performance.now() < 30_000
        ? stub
        : {
            ...available,
            "dist-tags": { ...releaseTags, latest: runtimeVersion }
          }
    );
  });
  const plan = await planRuntime(part, integrity);
  assert.equal(plan.exists, true);
  assert.equal(performance.now(), 30_000);
});

const priorVersion = "4.37.0-nightly-2026-11-12";
const priorRelease = {
  name: part.name,
  versions: { [priorVersion]: { name: part.name, version: priorVersion } },
  "dist-tags": { latest: priorVersion, [permanentTag]: priorVersion }
};
const listed = {
  name: part.name,
  version: runtimeVersion,
  dist: { integrity }
};

await test("a runtime with its prior tags waits without authorizing another upload", async (context) => {
  const cases = [stub, priorRelease].flatMap((initial) =>
    [false, true].map((exactFirst) => ({ initial, exactFirst }))
  );
  await Promise.all(
    cases.map(async ({ initial, exactFirst }) => {
      await context.test(
        `${initial["dist-tags"].latest}, exact first ${exactFirst}`,
        async (subtest) => {
          useClock(subtest);
          const previous = initial["dist-tags"];
          const tags = { ...previous, ...releaseTags };
          const versions = { ...initial.versions, [runtimeVersion]: listed };
          let first = exactFirst;
          subtest.mock.method(
            globalThis,
            "fetch",
            (url: string, options: RequestInit) => {
              assert.equal(options.method ?? "GET", "GET");
              if (url === exact) {
                return Response.json(published);
              }
              assert.equal(url, metadata);
              if (first) {
                first = false;
                return Response.json(initial);
              }
              return Response.json({
                name: part.name,
                versions,
                "dist-tags": performance.now() < 30_000 ? previous : tags
              });
            }
          );
          const state = await planRuntime(part, integrity);
          assert.equal(state.exists, true);
          assert.deepEqual(state.tags, tags);
          assert.equal(performance.now(), 30_000);
        }
      );
    })
  );
});

await test("package metadata and the Lean tag share five minutes", async (context) => {
  useClock(context);
  context.mock.method(globalThis, "fetch", (url: string) => {
    if (url === exact) {
      return Response.json(published);
    }
    assert.equal(url, metadata);
    return Response.json(
      performance.now() < 240_000
        ? stub
        : { ...stub, versions: { ...stub.versions, ...available.versions } }
    );
  });
  await assert.rejects(
    planRuntime(part, integrity),
    /300s .*waiting for Lean tag/u
  );
  assert.equal(performance.now(), 300_000);
});

await test("waiting for a runtime tag stops on registry drift", async (context) => {
  const versions = { ...priorRelease.versions, ...available.versions };
  const pending = { ...priorRelease, versions };
  const tags = priorRelease["dist-tags"];
  const changes = [
    { "dist-tags": { ...tags, next: priorVersion } },
    { "dist-tags": { ...tags, latest: runtimeVersion } },
    { versions: { ...versions, "4.36.0-nightly-2026-10-01": {} } },
    { versions: { ...versions, [`${runtimeVersion}.1`]: {} } },
    { versions: priorRelease.versions },
    ...[
      { ...listed, version: priorVersion },
      { ...listed, dist: { integrity, tarball: exact } },
      { ...listed, dist: { integrity: "wrong" } }
    ].map((entry) => ({ versions: { ...versions, [runtimeVersion]: entry } }))
  ];
  const responses = changes.flatMap((change) => [
    pending,
    { ...pending, ...change }
  ]);
  const pause = context.mock.method(timers, "setTimeout", () =>
    assert.fail("Unexpected retry")
  );
  context.mock.method(globalThis, "fetch", () =>
    Response.json(responses.shift())
  );
  await Array.fromAsync(changes, async () => {
    await assert.rejects(planRuntime(part, integrity));
  });
  assert.equal(responses.length, 0);
  assert.equal(pause.mock.callCount(), 0);
});

await test("a different runtime digest fails before waiting for provenance", async (context) => {
  const request = context.mock.method(globalThis, "fetch", () =>
    Response.json(published)
  );
  const pause = context.mock.method(timers, "setTimeout", () =>
    assert.fail("Unexpected retry")
  );
  await assert.rejects(
    runtimeArchive(part, "sha512-other"),
    /differs from the tested archive/u
  );
  assert.equal(request.mock.callCount(), 1);
  assert.equal(pause.mock.callCount(), 0);
});

await test("conflicting registry reads fail before a runtime upload", async (context) => {
  const pause = context.mock.method(timers, "setTimeout", () =>
    assert.fail("Unexpected retry")
  );
  const responses = [
    Response.json(available),
    Response.json(stub),
    Response.json(published),
    Response.json(stub),
    Response.json({ error: "unknown" }, { status: 404 }),
    Response.json(stub),
    new Response(null, { status: 503 })
  ];
  context.mock.method(globalThis, "fetch", () => {
    const response = responses.shift();
    assert.ok(response);
    return response;
  });
  await assert.rejects(
    planRuntime(part, "sha512-other"),
    /differs from the tested archive/u
  );
  await assert.rejects(
    planRuntime(part, "sha512-other"),
    /differs from the tested archive/u
  );
  await assert.rejects(
    planRuntime(part, integrity),
    /Unrecognized npm response/u
  );
  await assert.rejects(planRuntime(part, integrity), /503/u);
  assert.equal(responses.length, 0);
  assert.equal(pause.mock.callCount(), 0);
});

await test("the early runtime does not count as the signed target", () => {
  const initial = "4.38.0-alpha.20261209.1";
  const tags = { [`lean-${leanBaseVersion}`]: initial };
  for (const target of commonPackages) {
    const state = runtimeState(
      {
        name: target.name,
        versions: { [initial]: {} },
        "dist-tags": tags
      },
      target
    );
    assert.deepEqual(state, { tags, exists: false });
  }
});

await test("runtime publication requires current successful evidence for all four platform builds", () => {
  const sha = "a".repeat(40);
  const jobs = [
    "linux-proof",
    "macos-proof",
    "linux-arm64-proof",
    "macos-x64-proof"
  ].map((name) => ({
    name,
    run_attempt: 1,
    run_id: 17,
    head_sha: sha,
    status: "completed",
    conclusion: "success"
  }));
  const [linux, macos, ...secondary] = jobs;
  const retry = [
    linux,
    { ...macos, conclusion: "failure" },
    ...secondary,
    { ...macos, run_attempt: 2 }
  ];
  const check = (rows: readonly (typeof jobs)[number][]) => {
    checkRuntimeJobs(
      [{ jobs: rows, total_count: rows.length }],
      sha,
      "17",
      false
    );
  };
  check(jobs);
  check(retry);
  for (const conclusion of ["failure", "cancelled", "skipped"]) {
    assert.throws(() => {
      check([...jobs, { ...macos, run_attempt: 2, conclusion }]);
    });
  }
  assert.throws(() => {
    check(jobs.slice(1));
  });
  assert.throws(() => {
    check([...jobs, jobs[0]]);
  });
  assert.throws(() => {
    check([...jobs.slice(1), { ...jobs[0], head_sha: "b".repeat(40) }]);
  });
  checkRuntimeJobs(
    [
      {
        jobs: retry.map((row) => ({
          ...row,
          name: `runtime-build / ${row.name}`
        })),
        total_count: retry.length
      }
    ],
    sha,
    "17",
    true
  );
});

await test("runtime submission retries only its own unstarted job and reconciles a lost receipt", async (context) => {
  const jobName = `Publish runtime (${part.name})`;
  let current: {
    name: string;
    versions: Record<string, unknown>;
    "dist-tags": Record<string, string>;
  } = stub;
  context.mock.method(globalThis, "fetch", (url: string) => {
    if (url === exact) {
      return Object.hasOwn(current.versions, runtimeVersion)
        ? Response.json(published)
        : Response.json(`version not found: ${runtimeVersion}`, {
            status: 404
          });
    }
    assert.equal(url, metadata);
    return Response.json(current);
  });
  const before = await planRuntime(part, integrity);
  const unstarted = {
    name: jobName,
    run_attempt: 1,
    conclusion: "cancelled",
    runner_id: null,
    steps: []
  };
  const started = {
    ...unstarted,
    runner_id: 123,
    conclusion: "failure",
    steps: [{ name: "Submit runtime package", conclusion: "failure" }]
  };
  const history = (job: unknown) => [
    {
      jobs: [
        job,
        { ...started, name: `Publish runtime (${runtimeParts[1].name})` }
      ]
    }
  ];
  assert.equal(
    await planRuntimeSubmission(
      part,
      integrity,
      before,
      [{ jobs: [] }],
      1,
      jobName
    ),
    true
  );
  assert.equal(
    await planRuntimeSubmission(
      part,
      integrity,
      before,
      history(unstarted),
      2,
      jobName
    ),
    true
  );
  await assert.rejects(
    planRuntimeSubmission(
      part,
      integrity,
      before,
      history(started),
      2,
      jobName
    ),
    /Reconcile the previous runtime submission/u
  );
  current = {
    ...stub,
    versions: { ...stub.versions, [runtimeVersion]: published },
    "dist-tags": { ...stub["dist-tags"], ...releaseTags }
  };
  assert.equal(
    await planRuntimeSubmission(
      part,
      integrity,
      before,
      history(started),
      2,
      jobName
    ),
    false
  );
});

await test("runtime promotion readback accepts the exact advanced latest and rejects alias drift", async (context) => {
  const versions = { ...priorRelease.versions, [runtimeVersion]: published };
  let tags: Record<string, string> = {
    ...priorRelease["dist-tags"],
    ...releaseTags,
    latest: runtimeVersion
  };
  context.mock.method(globalThis, "fetch", (url: string) => {
    assert.equal(url, metadata);
    return Response.json({ name: part.name, versions, "dist-tags": tags });
  });
  const before = {
    tags: priorRelease["dist-tags"],
    exists: false,
    history: [priorVersion]
  };
  await checkRuntimePromotion(part, integrity, before);
  tags = { ...tags, next: runtimeVersion };
  await assert.rejects(
    checkRuntimePromotion(part, integrity, before),
    /Unexpected concurrent tag change/u
  );
  tags = { ...priorRelease["dist-tags"], ...releaseTags };
  await assert.rejects(checkRuntimePromotion(part, integrity, before));
});
