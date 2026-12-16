import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  access,
  cp,
  mkdir,
  mkdtempDisposable,
  readdir,
  realpath,
  rename,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { checkPayloadSize } from "../.github/scripts/npm-payload.ts";
import metadata from "../package.json" with { type: "json" };
import type { RuntimePackage } from "../src/lean-version.ts";
import {
  hostPlatform,
  leanModules,
  moduleExtensions,
  moduleFiles,
  nativeFiles,
  nativeLibrary,
  runtimeManifest,
  runtimeVersion
} from "../src/lean-version.ts";
import { runtimeNotices } from "./runtime-notices.ts";

const source = await realpath(process.argv[2]);
const destination = path.resolve(process.argv[3]);
await mkdir(path.join(destination, "modules"), { recursive: true });
await using stage = await mkdtempDisposable(path.join(destination, "build-"));

const sha512 = async (file: string, encoding: "base64" | "hex") => {
  const hash = createHash("sha512");
  await pipeline(createReadStream(file), hash);
  return hash.digest(encoding);
};

const pack = async (
  root: string,
  target: RuntimePackage,
  notice: string,
  manifest: Record<string, string>
) => {
  const { name } = target;
  await Promise.all(
    ["LICENSE", "LICENSES"].map(async (file) => {
      await cp(path.join(source, file), path.join(root, file));
    })
  );
  await writeFile(path.join(root, "NOTICE"), notice);
  const contents = JSON.stringify({
    ...runtimeManifest(target),
    license: "SEE LICENSE IN LICENSES",
    repository: metadata.repository,
    ...manifest
  });
  await writeFile(path.join(root, "package.json"), contents);
  const filename = execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--silent"],
    {
      cwd: root,
      encoding: "utf-8"
    }
  ).trim();
  const artifact = path.join(
    destination,
    "os" in target ? "" : "modules",
    `${path.basename(name)}.tgz`
  );
  await rename(path.join(root, filename), artifact);
  const { size } = await stat(artifact);
  checkPayloadSize(size, Buffer.byteLength(contents));
  const integrity = `sha512-${await sha512(artifact, "base64")}`;
  console.log(
    JSON.stringify({ name, version: runtimeVersion, size, integrity })
  );
  return integrity;
};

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
const archive = path.join(shared, "modules.ltar");
execFileSync(
  path.join(source, "bin/leantar"),
  [archive, "modules.trace", ...ordered],
  { cwd: stage.path, stdio: "inherit" }
);
const leanModulesSha512 = await sha512(archive, "hex");
const integrity = await pack(shared, leanModules, notices.modules, {
  description:
    "Compiled Init, Std, Lean and Lake modules for the Lean MCP runtime."
});
await writeFile(path.join(destination, "modules.integrity"), `${integrity}\n`);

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
await pack(native, hostPlatform, notices.native, {
  description: `Lean, Lake, and the Lean kernel checker for ${os} ${cpu}.`,
  leanModulesSha512
});
