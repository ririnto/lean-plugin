import { execFileSync } from "node:child_process";
import { cp, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));

export const packPackage = async (directory: string) => {
  const source = path.join(directory, "source");
  await mkdir(source);
  const copies = await Promise.allSettled([
    ...[
      "LICENSE",
      "README.md",
      "assets",
      "package.json",
      "pnpm-workspace.yaml",
      "src",
      "tsconfig.json"
    ].map(async (entry) => {
      await cp(path.join(repo, entry), path.join(source, entry), {
        recursive: true
      });
    }),
    symlink(
      path.join(repo, "node_modules"),
      path.join(source, "node_modules"),
      "junction"
    )
  ]);
  for (const result of copies) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
  const artifact = path.join(directory, "lean-plugin.tgz");
  execFileSync("pnpm", ["pack", "--out", artifact], {
    cwd: source,
    stdio: "pipe",
    timeout: 60_000
  });
  return artifact;
};

export const installPackage = async (directory: string) => {
  const artifact = await packPackage(directory);
  await writeFile(path.join(directory, "package.json"), "{}\n");
  execFileSync(
    "npm",
    [
      "install",
      "--prefer-offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      artifact
    ],
    { cwd: directory, stdio: "pipe", timeout: 60_000 }
  );
};
