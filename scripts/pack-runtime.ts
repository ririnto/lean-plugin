import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  cp,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";

import {
  hostPlatform,
  runtimePackage,
  runtimeParts,
  moduleHeader,
  moduleExtensions,
  moduleFiles,
  nativeFiles,
  nativeLibrary
} from "../src/lean-version.ts";
import { packRuntimePackage, sha512 } from "./pack-runtime-package.ts";
import { runtimeNotices } from "./runtime-notices.ts";

const source = await realpath(process.argv[2]);
const destination = path.resolve(process.argv[3]);
await mkdir(destination, { recursive: true });
await using stage = await mkdtempDisposable(path.join(destination, "build-"));

assert.ok(hostPlatform);
const { os, cpu } = hostPlatform;
const notices = await runtimeNotices(source, hostPlatform);
const shared = path.join(stage.path, "shared");
await mkdir(shared);
const entries = await readdir(path.join(source, "lib/lean"), {
  recursive: true
});
const modules = new Set(
  entries
    .filter((file) =>
      moduleExtensions.some((extension) => file.endsWith(`.${extension}`))
    )
    .map((file) => `lib/lean/${file}`)
);
for (const file of moduleFiles) {
  assert.ok(modules.has(file), file);
}
const ordered = [...modules]
  .filter((file) => file.endsWith(".olean"))
  .toSorted()
  .flatMap((file) => {
    const group = moduleExtensions
      .map((extension) => `${file.slice(0, -"olean".length)}${extension}`)
      .filter((entry) => modules.has(entry));
    assert.ok(
      group.length === 1 || group.length === moduleExtensions.length,
      file
    );
    return group;
  });
assert.equal(ordered.length, modules.size);
await symlink(path.join(source, "lib"), path.join(stage.path, "lib"), "dir");
await writeFile(path.join(stage.path, "modules.trace"), "0");
const archive = path.join(stage.path, "modules.ltar");
execFileSync(
  path.join(source, "bin/leantar"),
  [archive, "modules.trace", ...ordered],
  { cwd: stage.path, stdio: "inherit" }
);
const leanModulesSha512 = await sha512(archive, "hex");
const integrities: Record<string, string> = {
  [runtimePackage.name]: await packRuntimePackage(
    source,
    destination,
    shared,
    runtimePackage,
    notices.modules,
    {
      description:
        "Lean and Lake executables and a Node.js API for the official Lean runtime."
    }
  )
};
const modulesArchive = await readFile(archive);
assert.ok(modulesArchive.subarray(0, moduleHeader.length).equals(moduleHeader));
const boundary = "lib/lean/Lean/Environment.olean\0";
const offset = modulesArchive.indexOf(boundary);
assert.ok(
  offset > moduleHeader.length &&
    offset === modulesArchive.lastIndexOf(boundary)
);
await Array.fromAsync(runtimeParts, async (target) => {
  const root = path.join(stage.path, path.basename(target.name));
  await mkdir(root);
  const first = target.part === 1;
  await writeFile(
    path.join(root, "modules.ltar"),
    first
      ? modulesArchive.subarray(0, offset)
      : [moduleHeader, modulesArchive.subarray(offset)]
  );
  integrities[target.name] = await packRuntimePackage(
    source,
    destination,
    root,
    target,
    notices.modules,
    {
      description: first
        ? "Init, Lake, Lean compiler and elaboration modules for @lean-plugin/runtime."
        : "Lean environment, metaprogramming, parser, server, export and Std modules for @lean-plugin/runtime."
    }
  );
});
await writeFile(
  path.join(destination, "runtime.integrity"),
  JSON.stringify(integrities)
);

const native = path.join(stage.path, "native");
await cp(source, native, {
  recursive: true,
  dereference: true,
  filter: async (file) => {
    const entry = path.relative(source, file);
    if (["", "bin", "lib", "lib/lean"].includes(entry)) {
      return true;
    }
    if (!nativeFiles.includes(entry) && !nativeLibrary(entry)) {
      return false;
    }
    const target = await realpath(file);
    assert.ok(target.startsWith(`${source}${path.sep}`));
    const info = await stat(target);
    assert.ok(info.isFile() && info.size > 0, entry);
    return true;
  }
});
await Promise.all(
  nativeFiles.map(async (file) => {
    await access(path.join(native, file), constants.X_OK);
  })
);
await packRuntimePackage(
  source,
  destination,
  native,
  hostPlatform,
  notices.native,
  {
    description: `Lean, Lake, and the Lean kernel checker for ${os} ${cpu}.`,
    leanModulesSha512
  }
);
