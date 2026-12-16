import assert from "node:assert/strict";

export const leanBaseVersion = "4.38.0";
export const leanVersion = `${leanBaseVersion}-nightly-2026-12-09`;
export const runtimeVersion = leanVersion;

export const leanPlatforms = [
  { os: "darwin", cpu: "arm64" },
  { os: "darwin", cpu: "x64" },
  { os: "linux", cpu: "arm64" },
  { os: "linux", cpu: "x64" }
].map(({ os, cpu }) => ({
  os,
  cpu,
  name: `@lean-mcp/lean-mcp-${os}-${cpu}${os === "linux" ? "-gnu" : ""}`,
  release: `lean-${leanVersion}-${os}${cpu === "arm64" ? "_aarch64" : ""}`
}));

export const hostPlatform = leanPlatforms.find(
  ({ os, cpu }) => os === process.platform && cpu === process.arch
);

export const runtimeDependencies = Object.fromEntries(
  leanPlatforms.map(({ name }) => [name, runtimeVersion])
);

export const leanModules = { name: "@lean-mcp/lean-modules" };

export type RuntimePackage =
  | (typeof leanPlatforms)[number]
  | typeof leanModules;

export const runtimeManifest = (target: RuntimePackage) => ({
  name: target.name,
  version: runtimeVersion,
  ...("os" in target && {
    os: [target.os],
    cpu: [target.cpu],
    ...(target.os === "linux" && { libc: ["glibc"] }),
    dependencies: { [leanModules.name]: runtimeVersion }
  })
});

export const checkRuntimePackage = (
  manifest: Record<string, unknown>,
  target: RuntimePackage
) => {
  const expected = runtimeManifest(target);
  assert.equal(manifest.name, expected.name);
  assert.equal(manifest.version, expected.version);
  if ("os" in target) {
    assert.ok(typeof manifest.leanModulesSha512 === "string");
    assert.match(manifest.leanModulesSha512, /^[0-9a-f]{128}$/u);
  } else {
    assert.equal(manifest.leanModulesSha512, undefined);
  }
  for (const field of ["os", "cpu", "libc", "dependencies"] as const) {
    assert.deepEqual(manifest[field], expected[field]);
  }
  for (const field of [
    "bin",
    "scripts",
    "optionalDependencies",
    "peerDependencies",
    "bundledDependencies",
    "bundleDependencies",
    "publishConfig",
    "private"
  ]) {
    assert.equal(
      manifest[field],
      undefined,
      `Unexpected runtime field ${field}`
    );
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
