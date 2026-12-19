import assert from "node:assert/strict";

import { runtimeMetadata } from "./runtime-metadata.ts";

export const runtimeVersion = runtimeMetadata.version;
export const leanVersion = runtimeVersion.slice(
  0,
  runtimeVersion.lastIndexOf(".")
);
export const leanBaseVersion = leanVersion.slice(0, leanVersion.indexOf("-"));

const nightly = /-(?<tag>nightly-\d{4}-\d{2}-\d{2})$/u.exec(leanVersion)?.groups
  ?.tag;
export const leanRelease = {
  repository:
    nightly === undefined ? "leanprover/lean4" : "leanprover/lean4-nightly",
  tag: nightly ?? `v${leanVersion}`
};

export const leanPlatforms = [
  { os: "darwin", cpu: "arm64" },
  { os: "darwin", cpu: "x64" },
  { os: "linux", cpu: "arm64" },
  { os: "linux", cpu: "x64" }
].map(({ os, cpu }) => {
  const platform = `${os}-${cpu}${os === "linux" ? "-gnu" : ""}`;
  return {
    os,
    cpu,
    platform,
    name: `@lean-plugin/runtime.${platform}`,
    release: `lean-${leanVersion}-${os}${cpu === "arm64" ? "_aarch64" : ""}`
  };
});

export const hostPlatform = leanPlatforms.find(
  ({ os, cpu }) => os === process.platform && cpu === process.arch
);

export const platformDependencies = Object.fromEntries(
  leanPlatforms.map(({ name }) => [name, runtimeVersion])
);

export const runtimePackage = { name: runtimeMetadata.name };
export const runtimeParts = [1, 2].map((part) => ({
  name: `@lean-plugin/runtime.part${part}`,
  part
}));
export const commonPackages = [runtimePackage, ...runtimeParts];
export const moduleHeader = Buffer.concat([
  Buffer.from("LTAR"),
  Buffer.alloc(8),
  Buffer.from("modules.trace\0")
]);
export const runtimeAlias = "lean-plugin-runtime";
export const runtimeDependencies = {
  [runtimeAlias]: `npm:${runtimePackage.name}@${runtimeVersion}`
};
export type RuntimePackage =
  | (typeof leanPlatforms)[number]
  | (typeof runtimeParts)[number]
  | typeof runtimePackage;

export const runtimeManifest = (target: RuntimePackage) => {
  const identity = { name: target.name, version: runtimeVersion };
  if ("os" in target) {
    return {
      ...identity,
      os: [target.os],
      cpu: [target.cpu],
      ...(target.os === "linux" && { libc: ["glibc"] })
    };
  }
  if ("part" in target) {
    return identity;
  }
  return {
    ...identity,
    type: runtimeMetadata.type,
    exports: runtimeMetadata.exports,
    types: runtimeMetadata.types,
    bin: runtimeMetadata.bin,
    engines: runtimeMetadata.engines,
    dependencies: Object.fromEntries(
      runtimeParts.map(({ name }) => [name, runtimeVersion])
    ),
    optionalDependencies: platformDependencies
  };
};

export const checkRuntimePackage = (
  manifest: Record<string, unknown>,
  target: RuntimePackage
) => {
  const expected: Record<string, unknown> = runtimeManifest(target);
  for (const field of [
    "name",
    "version",
    "os",
    "cpu",
    "libc",
    "type",
    "types",
    "exports",
    "engines",
    "bin",
    "scripts",
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundledDependencies",
    "bundleDependencies",
    "publishConfig",
    "private",
    "tag"
  ]) {
    assert.deepEqual(
      manifest[field],
      expected[field],
      `Unexpected runtime field ${field}`
    );
  }
  if ("os" in target) {
    assert.ok(typeof manifest.leanModulesSha512 === "string");
    assert.match(manifest.leanModulesSha512, /^[0-9a-f]{128}$/u);
  } else {
    assert.equal(manifest.leanModulesSha512, undefined);
  }
};

export const nativeFiles = [
  "bin/cadical",
  "bin/leantar",
  "bin/lean",
  "bin/lake",
  "bin/leanchecker",
  "bin/leanexport",
  "bin/leanir"
];

export const nativeLibrary = (file: string) =>
  /^lib\/lean\/lib[\w.+-]+\.(?:dylib|so(?:\.\d+)*)$/u.test(file) ||
  /^lib\/lib(?:c\+\+|c\+\+abi|unwind|gcc_s|atomic)\.so(?:\.\d+)*$/u.test(file);

export const moduleExtensions = [
  "olean",
  "olean.server",
  "olean.private",
  "ir",
  "ir.sig"
];

export const moduleFiles = ["Init", "Std", "Lean", "Lake"].flatMap((module) =>
  moduleExtensions.map((extension) => `lib/lean/${module}.${extension}`)
);
