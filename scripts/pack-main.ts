import { execFileSync } from "node:child_process";
import { cp, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import metadata from "../package.json" with { type: "json" };
import { runtimeDependencies } from "../src/lean-version.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));

export const packMain = async (
  artifact: string,
  runtime: "managed" | "npm" = "npm",
  timeout = 60_000
) => {
  await using stage = await mkdtempDisposable(
    path.join(tmpdir(), "lean-mcp-pack-")
  );
  const source = stage.path;
  await Promise.all([
    ...[
      "LICENSE",
      "README.md",
      "assets",
      "docs/macos.md",
      "pnpm-workspace.yaml",
      "src",
      "tsconfig.json"
    ].map(async (entry) => {
      await cp(path.join(repo, entry), path.join(source, entry), {
        recursive: true
      });
    }),
    writeFile(
      path.join(source, "package.json"),
      JSON.stringify(
        runtime === "npm"
          ? { ...metadata, optionalDependencies: runtimeDependencies }
          : metadata
      )
    ),
    symlink(
      path.join(repo, "node_modules"),
      path.join(source, "node_modules"),
      "junction"
    )
  ]);
  execFileSync("pnpm", ["pack", "--out", artifact], {
    cwd: source,
    timeout
  });
  return artifact;
};

if (import.meta.main) {
  await packMain(path.resolve(process.argv[2]));
}
