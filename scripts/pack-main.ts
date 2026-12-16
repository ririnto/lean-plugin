import { execFileSync } from "node:child_process";
import {
  cp,
  mkdtempDisposable,
  symlink,
  unlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import metadata from "../package.json" with { type: "json" };
import {
  runtimeDependencies,
  runtimePackage,
  runtimeVersion
} from "../src/lean-version.ts";
import { cliVersion, pluginVersion } from "./cli-version.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));

export const packMain = async (
  artifact: string,
  runtime: "managed" | "npm" = "npm",
  timeout = 60_000,
  cli?: string,
  plugin?: string
) => {
  await using stage = await mkdtempDisposable(
    path.join(tmpdir(), "lean-plugin-pack-")
  );
  const source = stage.path;
  const manifest = path.join(source, "package.json");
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
    writeFile(manifest, JSON.stringify(metadata)),
    symlink(
      path.join(repo, "node_modules"),
      path.join(source, "node_modules"),
      "junction"
    )
  ]);
  const options = { cwd: source, timeout };
  execFileSync("npm", ["run", "build"], options);
  await unlink(path.join(source, "node_modules"));
  const common = {
    version: metadata.version,
    license: metadata.license,
    repository: metadata.repository,
    type: metadata.type,
    engines: metadata.engines
  };
  const dependencies = runtime === "npm" ? runtimeDependencies : {};
  await writeFile(
    manifest,
    JSON.stringify({
      ...common,
      name: metadata.name,
      description: metadata.description,
      bin: metadata.bin,
      files: metadata.files,
      dependencies: { ...metadata.dependencies, ...dependencies }
    })
  );
  execFileSync("pnpm", ["pack", "--out", artifact], options);
  if (plugin !== undefined) {
    await cp(
      path.join(repo, "docs/lean-plugin.md"),
      path.join(source, "README.md")
    );
    await writeFile(
      manifest,
      JSON.stringify({
        ...common,
        name: "lean-plugin",
        version: pluginVersion,
        description:
          "Run Lean, Lake, isolated project checks and the Lean MCP server.",
        bin: { lean: "dist/plugin.js" },
        files: ["dist/plugin.js", "dist/cli.js", ...metadata.files],
        dependencies: {
          ...metadata.dependencies,
          "lean-plugin-runtime": `npm:${runtimePackage.name}@${runtimeVersion}`
        }
      })
    );
    execFileSync("pnpm", ["pack", "--out", plugin], options);
  }
  if (cli !== undefined) {
    await cp(path.join(repo, "docs/cli.md"), path.join(source, "README.md"));
    await writeFile(
      manifest,
      JSON.stringify({
        ...common,
        name: "@lean-plugin/cli",
        version: cliVersion,
        description: "Run Lean and Lake or check a project in isolation.",
        bin: { lean: "dist/cli.js" },
        files: [
          "dist/cli.js",
          ...metadata.files.filter(
            (file) =>
              file.startsWith("dist/") &&
              file.endsWith(".js") &&
              !["dist/server.js", "dist/mcp-tools.js"].includes(file)
          )
        ],
        dependencies: { ...dependencies, zod: metadata.dependencies.zod }
      })
    );
    execFileSync("pnpm", ["pack", "--out", cli], options);
  }
  return artifact;
};

if (import.meta.main) {
  await packMain(
    path.resolve(process.argv[2]),
    "npm",
    60_000,
    process.argv[3] === undefined ? undefined : path.resolve(process.argv[3]),
    process.argv[4] === undefined ? undefined : path.resolve(process.argv[4])
  );
}
