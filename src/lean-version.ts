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

export const runtimeFiles = [
  "bin/lean",
  "bin/lake",
  "bin/leanchecker",
  "bin/leanexport",
  "bin/leanir",
  ...["Init", "Std", "Lean", "Lake"].flatMap((module) =>
    ["olean", "olean.private", "olean.server", "ir"].map(
      (extension) => `lib/lean/${module}.${extension}`
    )
  )
];
