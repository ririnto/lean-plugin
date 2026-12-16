import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  access,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm
} from "node:fs/promises";
import { findPackageJSON } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import type { CustomPromisify } from "node:util";
import { promisify } from "node:util";

import type { RuntimePackage } from "./lean-version.ts";
import {
  checkRuntimePackage,
  hostPlatform,
  moduleFiles,
  nativeFiles,
  nativeLibrary,
  runtimePackage,
  runtimeVersion
} from "./lean-version.ts";
import { cachedRoot } from "./runtime-cache.ts";
import { separateFromProject } from "./runtime-paths.ts";
import { bubblewrap, namespaceArgs, profile } from "./runtime-sandbox.ts";

const executableCommand: CustomPromisify<typeof execFile.__promisify__> =
  execFile;
const execute = promisify(executableCommand);

export interface LeanRuntime extends AsyncDisposable {
  readonly sysroot: string;
  readonly lean: string;
  readonly lake: string;
  readonly env: Readonly<Record<string, string>>;
  readonly assertOutside: (project: string) => void;
  readonly close: () => Promise<void>;
}

const checkFiles = async (
  root: string,
  files: readonly string[],
  mode: number
) => {
  await Promise.all(
    files.map(async (entry) => {
      const file = path.join(root, entry);
      const info = await lstat(file);
      assert.ok(
        info.isFile() && info.size > 0 && (await realpath(file)) === file,
        entry
      );
      await access(file, mode);
    })
  );
};

const checkedPackage = async (root: string, target: RuntimePackage) => {
  await checkFiles(root, ["package.json"], constants.R_OK);
  const value: unknown = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf-8")
  );
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value)
  );
  const metadata = Object.fromEntries(Object.entries(value));
  checkRuntimePackage(metadata, target);
  return metadata;
};

const restoreModules = async (
  root: string,
  native: string,
  modules: string,
  digest: string,
  signal: AbortSignal
) => {
  const archive = path.join(root, "modules.ltar");
  await copyFile(
    path.join(modules, "modules.ltar"),
    archive,
    constants.COPYFILE_FICLONE
  );
  const hash = createHash("sha512");
  await pipeline(createReadStream(archive), hash, { signal });
  assert.equal(
    hash.digest("hex"),
    digest,
    "Lean module archive integrity mismatch."
  );
  const mac = process.platform === "darwin";
  const executable = mac ? "/usr/bin/sandbox-exec" : bubblewrap;
  const args = mac
    ? [
        "-D",
        `TOOLCHAIN=${native}`,
        "-D",
        `WORK=${root}`,
        "-D",
        `WRITE=${root}`,
        "-p",
        profile,
        path.join(native, "bin/leantar")
      ]
    : [
        ...(await namespaceArgs(native)),
        "--bind",
        root,
        "/modules",
        "--chdir",
        "/modules",
        "--",
        "/toolchain/bin/leantar"
      ];
  try {
    await execute(
      executable,
      [...args, "--jobs", "1", "-f", "-x", "modules.ltar"],
      {
        cwd: root,
        env: { HOME: root, TMPDIR: root, PATH: `${native}/bin:/usr/bin:/bin` },
        timeout: 120_000,
        killSignal: "SIGKILL",
        signal
      }
    );
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(
      `Could not restore Lean modules with ${executable}. Check the sandbox and available disk space.`,
      { cause: error }
    );
  }
  await rm(archive);
  await rm(path.join(root, "modules.trace"));
  await checkFiles(root, moduleFiles, constants.R_OK);
  await mkdir(path.join(root, "bin"));
  const entries = await readdir(path.join(native, "lib"), { recursive: true });
  const libraries = entries
    .map((file) => path.join("lib", file))
    .filter(nativeLibrary);
  await checkFiles(native, libraries, constants.R_OK);
  await Array.fromAsync([...nativeFiles, ...libraries], async (entry) => {
    signal.throwIfAborted();
    await cp(path.join(native, entry), path.join(root, entry), {
      mode: constants.COPYFILE_FICLONE,
      force: false,
      errorOnExist: true
    });
  });
};

export const openRuntime = async ({
  signal = new AbortController().signal,
  project,
  cache = false
}: {
  readonly signal?: AbortSignal;
  readonly project?: string;
  readonly cache?: boolean;
} = {}): Promise<LeanRuntime> => {
  signal.throwIfAborted();
  assert.ok(
    hostPlatform,
    "Lean requires macOS or glibc Linux on x64 or arm64."
  );
  const modules = await realpath(
    fileURLToPath(new URL("../", import.meta.url))
  );
  await checkedPackage(modules, runtimePackage);
  const file = findPackageJSON(hostPlatform.name, import.meta.url);
  assert.ok(
    file !== undefined,
    `Install ${hostPlatform.name}@${runtimeVersion} with optional dependencies enabled.`
  );
  const native = await realpath(path.dirname(file));
  const metadata = await checkedPackage(native, hostPlatform);
  const digest: unknown = metadata.leanModulesSha512;
  assert.ok(typeof digest === "string");
  await checkFiles(native, nativeFiles, constants.X_OK);
  await checkFiles(modules, ["modules.ltar"], constants.R_OK);
  const selected = project === undefined ? undefined : await realpath(project);
  const restore = async (root: string) => {
    if (selected !== undefined) {
      for (const source of [modules, native, root]) {
        separateFromProject(selected, source);
      }
    }
    await restoreModules(root, native, modules, digest, signal);
  };
  const sysroot = cache
    ? await cachedRoot(
        `${runtimeVersion}-${hostPlatform.platform}-${digest}`,
        signal,
        restore
      )
    : await realpath(await mkdtemp("/tmp/lean-runtime-"));
  const assertOutside = (directory: string) => {
    for (const source of [modules, native, sysroot]) {
      separateFromProject(directory, source);
    }
  };
  let removal: Promise<void> | undefined;
  const close = async () => {
    if (!cache) {
      removal ??= rm(sysroot, { recursive: true, force: true });
      await removal;
    }
  };
  try {
    if (!cache) {
      await restore(sysroot);
    }
    if (selected !== undefined) {
      assertOutside(selected);
    }
    await checkFiles(sysroot, nativeFiles, constants.X_OK);
    await checkFiles(sysroot, moduleFiles, constants.R_OK);
    signal.throwIfAborted();
    return {
      sysroot,
      lean: path.join(sysroot, "bin/lean"),
      lake: path.join(sysroot, "bin/lake"),
      env: {
        LEAN_SYSROOT: sysroot,
        PATH: `${sysroot}/bin:/usr/bin:/bin`,
        LAKE_NO_CACHE: "1"
      },
      assertOutside,
      close,
      [Symbol.asyncDispose]: close
    };
  } catch (error) {
    await close();
    throw error;
  }
};
