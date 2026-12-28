import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { record, registry, waitFor } from "./release-state.ts";

interface AuditPackage {
  name: string;
  version: string;
  integrity: string;
  options?: string[];
  missingOptional?: () => Promise<boolean>;
}

const installOptions = (target: AuditPackage) => [
  "--ignore-scripts",
  ...(target.options ?? []),
  "--no-audit",
  "--no-fund",
  `--registry=${registry}`
];

const installManifest = ({ name, version, missingOptional }: AuditPackage) => ({
  [missingOptional === undefined ? "dependencies" : "optionalDependencies"]: {
    [name]: version
  }
});

const resolveLock = async (target: AuditPackage, deadline: number) => {
  const { name, version, integrity, missingOptional } = target;
  await using attempt = await mkdtempDisposable(
    path.join(tmpdir(), "lean-resolve-")
  );
  const manifest = installManifest(target);
  await writeFile(
    path.join(attempt.path, "package.json"),
    JSON.stringify(manifest)
  );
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
      ...installOptions(target)
    ],
    {
      cwd: attempt.path,
      encoding: "utf-8",
      timeout: Math.min(60_000, remaining)
    }
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const entries = await readdir(attempt.path);
  const files = entries.toSorted();
  if (result.status !== 0) {
    assert.deepEqual(files, ["package.json"]);
    const failure = `npm failed to resolve ${name}@${version}`;
    let error: Record<string, unknown>;
    try {
      error = record(record(JSON.parse(result.stdout)).error);
    } catch (error_) {
      throw new Error(failure, { cause: error_ });
    }
    assert.ok(
      result.status === 1 &&
        error.code === "ETARGET" &&
        error.summary === `No matching version found for ${name}@${version}.`,
      failure
    );
    return "npm returned ETARGET for the tested version";
  }
  assert.deepEqual(files, ["package-lock.json", "package.json"]);
  const lock = await readFile(path.join(attempt.path, "package-lock.json"));
  const packages = record(record(JSON.parse(lock.toString())).packages);
  assert.deepEqual(packages[""], manifest);
  const key = `node_modules/${name}`;
  if (missingOptional !== undefined && !Object.hasOwn(packages, key)) {
    assert.deepEqual(Object.keys(packages), [""]);
    assert.ok(
      await missingOptional(),
      `npm omitted the available platform ${name}`
    );
    return "platform version missing from npm install metadata";
  }
  assert.partialDeepStrictEqual(packages[key], {
    version,
    resolved: `${registry}/${name}/-/${path.basename(name)}-${version}.tgz`,
    integrity
  });
  return lock;
};

export const installForAudit = async (
  cwd: string,
  target: AuditPackage,
  start: number | undefined
) => {
  const { name, version } = target;
  const manifest = JSON.stringify(installManifest(target));
  await writeFile(path.join(cwd, "package.json"), manifest);
  if (start !== undefined) {
    const lock = await waitFor(
      `${name}@${version} installation`,
      async (deadline) => await resolveLock(target, deadline),
      undefined,
      start
    );
    await writeFile(path.join(cwd, "package-lock.json"), lock);
  }
  childProcess.execFileSync(
    "npm",
    [
      ...(start === undefined ? ["install"] : ["ci", "--fetch-retries=0"]),
      ...installOptions(target)
    ],
    { cwd, stdio: "inherit" }
  );
  const installed = await readFile(
    path.join(cwd, "node_modules", name, "package.json"),
    "utf-8"
  );
  assert.partialDeepStrictEqual(JSON.parse(installed), { name, version });
};
