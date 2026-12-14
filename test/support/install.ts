import { execFile } from "node:child_process";
import type { DisposableTempDir } from "node:fs/promises";
import {
  cp,
  mkdir,
  mkdtempDisposable,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CustomPromisify } from "node:util";
import { promisify } from "node:util";

const command: CustomPromisify<typeof execFile.__promisify__> = execFile;
export const runCommand = promisify(command);
const repo = fileURLToPath(new URL("../..", import.meta.url));
let packageDirectory: DisposableTempDir | undefined;

export const finishAll = async (tasks: readonly Promise<unknown>[]) => {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
};

const pack = async (directory: string, timeout: number) => {
  const source = path.join(directory, "source");
  await mkdir(source);
  await finishAll([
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
  const artifact = path.join(directory, "lean-mcp-lean-mcp.tgz");
  await runCommand("pnpm", ["pack", "--out", artifact], {
    cwd: source,
    timeout
  });
  return artifact;
};

export const globalTeardown = async () => {
  if (packageDirectory !== undefined) {
    delete process.env.LEAN_PLUGIN_TEST_ARCHIVE;
    await packageDirectory.remove();
    packageDirectory = undefined;
  }
};

export const globalSetup = async () => {
  packageDirectory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-plugin-pack-")
  );
  try {
    process.env.LEAN_PLUGIN_TEST_ARCHIVE = await pack(
      packageDirectory.path,
      60_000
    );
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
  await runCommand(
    "npm",
    [
      "install",
      "--prefer-offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      artifact
    ],
    { cwd: directory, timeout }
  );
  return path.join(directory, "node_modules", ".bin", "lean-mcp");
};
