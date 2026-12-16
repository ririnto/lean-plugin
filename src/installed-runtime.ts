import assert from "node:assert/strict";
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

import { z } from "zod/v4";

import type { RuntimePackage } from "./lean-version.ts";
import {
  checkRuntimePackage,
  hostPlatform,
  moduleFiles,
  leanModules,
  nativeFiles,
  nativeLibrary
} from "./lean-version.ts";
import { namespaceArgs, runSandboxPhase } from "./linux-sandbox.ts";
import { runMacPhase } from "./macos-sandbox.ts";
import { separateFromProject } from "./workspace.ts";

const resolvePackage = async (
  target: RuntimePackage,
  from: string,
  project: string
) => {
  const file = findPackageJSON(target.name, from);
  assert.ok(file !== undefined);
  const root = await realpath(path.dirname(file));
  separateFromProject(project, root);
  const manifest = path.join(root, "package.json");
  const info = await lstat(manifest);
  assert.ok(info.isFile());
  const metadata = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(await readFile(manifest, "utf-8")));
  checkRuntimePackage(metadata, target);
  return { root, manifest, metadata };
};

const checkFiles = async (root: string, files: string[], mode: number) => {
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

const prepare = async (from: string, project: string, signal: AbortSignal) => {
  signal.throwIfAborted();
  assert.ok(hostPlatform);
  const native = await resolvePackage(hostPlatform, from, project);
  await checkFiles(native.root, nativeFiles, constants.X_OK);
  const modules = await resolvePackage(leanModules, native.manifest, project);
  await checkFiles(modules.root, ["modules.ltar"], constants.R_OK);
  const stage = await mkdtemp("/tmp/lean-runtime-");
  const remove = async () => {
    await rm(stage, { recursive: true, force: true });
  };
  try {
    const root = await realpath(stage);
    separateFromProject(project, root);
    const archive = path.join(root, "modules.ltar");
    await copyFile(
      path.join(modules.root, "modules.ltar"),
      archive,
      constants.COPYFILE_FICLONE
    );
    const digest = createHash("sha512");
    await pipeline(createReadStream(archive), digest, { signal });
    assert.equal(digest.digest("hex"), native.metadata.leanModulesSha512);
    const unpack =
      process.platform === "darwin"
        ? await runMacPhase(native.root, signal, {
            phase: "unpack modules",
            copy: root
          })
        : await runSandboxPhase(
            "unpack modules",
            [
              ...(await namespaceArgs(native.root)),
              "--bind",
              root,
              "/modules",
              "--chdir",
              "/modules",
              "--",
              "/toolchain/bin/leantar",
              "--jobs",
              "1",
              "-f",
              "-x",
              "modules.ltar"
            ],
            signal
          );
    assert.equal(unpack.code, 0, unpack.output);
    await rm(archive);
    await rm(path.join(root, "modules.trace"));
    await checkFiles(root, moduleFiles, constants.R_OK);
    await mkdir(path.join(root, "bin"));
    const entries = await readdir(path.join(native.root, "lib"), {
      recursive: true
    });
    const libraries = entries
      .map((file) => path.join("lib", file))
      .filter(nativeLibrary);
    await checkFiles(native.root, libraries, constants.R_OK);
    await Array.fromAsync([...nativeFiles, ...libraries], async (entry) => {
      signal.throwIfAborted();
      await cp(path.join(native.root, entry), path.join(root, entry), {
        mode: constants.COPYFILE_FICLONE,
        force: false,
        errorOnExist: true
      });
    });
    return { root, sources: [native.root, modules.root], remove };
  } catch (error) {
    await remove();
    throw error;
  }
};

export const installedRuntime = (from: string, signal: AbortSignal) => {
  let preparation: ReturnType<typeof prepare> | undefined;
  return {
    async open(project: string) {
      preparation ??= prepare(from, project, signal);
      const pending = preparation;
      let prepared;
      try {
        prepared = await pending;
      } catch (error) {
        if (preparation === pending) {
          preparation = undefined;
        }
        throw error;
      }
      const { root, sources } = prepared;
      for (const source of sources) {
        separateFromProject(project, source);
      }
      separateFromProject(project, root);
      return root;
    },
    async [Symbol.asyncDispose]() {
      if (preparation !== undefined) {
        const prepared = await preparation;
        await prepared.remove();
      }
    }
  };
};
