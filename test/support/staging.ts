import assert from "node:assert/strict";
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile
} from "node:fs/promises";
import path from "node:path";

import { installPackage } from "./install.ts";
import { connectSpawnedClient, spawnVerifier } from "./mcp.ts";

export const finishSetup = async (writes: Promise<unknown>[]) => {
  for (const result of await Promise.allSettled(writes)) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
};

export const stagePaths = async (parent: string) => {
  const entries = await readdir(parent);
  return entries.map((entry) => path.join(parent, entry));
};

export const writeToolchain = async (
  root: string,
  lake: string,
  lean = `${lake.split("\n", 1)[0]}\nprintf 'Lean (version 4.38.0-nightly-2026-12-09, stub)\\n'\n`
) => {
  const bin = path.join(root, "bin");
  await mkdir(bin, { recursive: true });
  await finishSetup([
    writeFile(path.join(bin, "lean"), lean, { mode: 0o700 }),
    writeFile(path.join(bin, "lake"), lake, { mode: 0o700 })
  ]);
  return root;
};

export const prepareInstalledProject = async (
  cleanup: AsyncDisposableStack,
  prefix: string,
  inputs: Readonly<Record<string, string>>
) => {
  const { path: root } = cleanup.use(await mkdtempDisposable(prefix));
  const project = path.join(root, "project");
  const staging = path.join(root, "staging");
  const preload = path.join(root, "staging.mjs");
  await finishSetup([
    mkdir(project),
    mkdir(staging),
    writeFile(
      preload,
      `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
const { mkdtemp } = fs;
fs.mkdtemp = async (prefix, options) =>
  await mkdtemp(
    prefix === "/tmp/lean-plugin-"
      ? fileURLToPath(new URL("./staging/lean-plugin-", import.meta.url))
      : prefix,
    options
  );
syncBuiltinESMExports();
`
    )
  ]);
  const files = Object.entries(inputs).map(([file, body]) => ({
    file: path.join(project, file),
    body
  }));
  await finishSetup(
    files.map(async ({ file, body }) => {
      await writeFile(file, body);
    })
  );
  const executable = await installPackage(root, 30_000);
  return {
    root,
    project,
    staging,
    executable,
    assertStagesEmpty: async () => {
      assert.deepEqual(await readdir(staging), []);
    },
    assertSources: async () => {
      const sources = files.map(async ({ file, body }) => {
        assert.equal(await readFile(file, "utf-8"), body);
      });
      await finishSetup(sources);
    },
    start: async (
      owner: AsyncDisposableStack,
      toolchain: string,
      options: Parameters<typeof connectSpawnedClient>[2],
      {
        staged = false,
        command = executable,
        ...launch
      }: NonNullable<Parameters<typeof spawnVerifier>[3]> & {
        staged?: boolean;
        command?: string;
      } = {}
    ) => {
      const child = spawnVerifier(
        staged ? process.execPath : command,
        project,
        toolchain,
        staged ? { ...launch, args: ["--import", preload, executable] } : launch
      );
      const connection = await connectSpawnedClient(owner, child, options);
      const diagnostics = async (
        file: string,
        timeout: number,
        signal?: AbortSignal
      ) =>
        await connection.client.callTool(
          { name: "lean_diagnostics", arguments: { file } },
          { timeout, signal }
        );
      const expectExit = async (code: number) => {
        assert.ok(await connection.waitForExit(performance.now() + 5000));
        assert.equal(child.exitCode, code);
      };
      return { child, ...connection, diagnostics, expectExit };
    }
  };
};
