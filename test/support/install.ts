import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
let packageDirectory: string | undefined;

const pack = async (directory: string, timeout: number) => {
  const source = path.join(directory, "source");
  await mkdir(source);
  const copies = await Promise.allSettled([
    ...[
      "LICENSE",
      "README.md",
      "assets",
      "docs/macos.md",
      "examples/lean-mcp.yaml",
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
    timeout
  });
  return artifact;
};

export const globalTeardown = async () => {
  if (packageDirectory !== undefined) {
    delete process.env.LEAN_PLUGIN_TEST_ARCHIVE;
    await rm(packageDirectory, { recursive: true, force: true });
    packageDirectory = undefined;
  }
};

export const globalSetup = async () => {
  packageDirectory = await mkdtemp(path.join(tmpdir(), "lean-plugin-pack-"));
  try {
    process.env.LEAN_PLUGIN_TEST_ARCHIVE = await pack(packageDirectory, 60_000);
  } catch (error) {
    await globalTeardown();
    throw error;
  }
};

export const packFixture = async (directory: string, timeout = 60_000) =>
  process.env.LEAN_PLUGIN_TEST_ARCHIVE ?? (await pack(directory, timeout));

export const installPackage = async (directory: string, timeout = 60_000) => {
  const artifact = await packFixture(directory, timeout);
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
    { cwd: directory, stdio: "pipe", timeout }
  );
  return path.join(directory, "node_modules", ".bin", "lean-plugin");
};
