import { execFile } from "node:child_process";
import type { DisposableTempDir } from "node:fs/promises";
import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CustomPromisify } from "node:util";
import { promisify } from "node:util";

import { packMain } from "../../scripts/pack-main.ts";

const command: CustomPromisify<typeof execFile.__promisify__> = execFile;
export const runCommand = promisify(command);
let packageDirectory: DisposableTempDir | undefined;

export const finishAll = async (tasks: readonly Promise<unknown>[]) => {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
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
    process.env.LEAN_PLUGIN_TEST_ARCHIVE = await packMain(
      path.join(packageDirectory.path, "lean-mcp-lean-mcp.tgz"),
      "managed"
    );
  } catch (error) {
    await globalTeardown();
    throw error;
  }
};

export const packFixture = async (directory: string, timeout = 60_000) =>
  process.env.LEAN_PLUGIN_TEST_ARCHIVE ??
  (await packMain(
    path.join(directory, "lean-mcp-lean-mcp.tgz"),
    "managed",
    timeout
  ));

export const installPackage = async (
  directory: string,
  timeout = 60_000,
  archive?: string
) => {
  const artifact = archive ?? (await packFixture(directory, timeout));
  await writeFile(path.join(directory, "package.json"), "{}\n");
  await runCommand(
    "npm",
    [
      "install",
      "--prefer-offline",
      ...(archive === undefined ? [] : ["--omit=optional"]),
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      artifact
    ],
    { cwd: directory, timeout }
  );
  return path.join(directory, "node_modules", ".bin", "lean-mcp");
};
