import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  appendFile,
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
} from "../packages/runtime/src/lean-version.ts";
import { packRuntimePackage, sha512 } from "./pack-runtime-package.ts";
import { runtimeNotices } from "./runtime-notices.ts";
import { stageWorkspace } from "./stage-workspace.ts";

const source = await realpath(process.argv[2]);
const destination = path.resolve(process.argv[3]);
await mkdir(destination, { recursive: true });
await using stage = await mkdtempDisposable(path.join(destination, "build-"));

assert.ok(hostPlatform);
const notices = await runtimeNotices(source, hostPlatform);
const workspace = path.join(stage.path, "workspace");
await stageWorkspace(workspace);
const packages = path.join(workspace, "packages");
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
    path.join(packages, path.basename(runtimePackage.name)),
    runtimePackage,
    notices.modules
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
  const root = path.join(packages, path.basename(target.name));
  const part = path.join(root, "modules.ltar");
  if (target.part === 1) {
    await writeFile(part, modulesArchive.subarray(0, offset));
  } else {
    await writeFile(part, moduleHeader);
    await appendFile(part, modulesArchive.subarray(offset));
  }
  integrities[target.name] = await packRuntimePackage(
    source,
    destination,
    root,
    target,
    notices.modules
  );
});
await writeFile(
  path.join(destination, "runtime.integrity"),
  JSON.stringify(integrities)
);

const native = path.join(packages, path.basename(hostPlatform.name));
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
  leanModulesSha512
);
