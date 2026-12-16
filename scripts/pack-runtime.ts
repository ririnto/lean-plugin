import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  cp,
  mkdir,
  mkdtempDisposable,
  realpath,
  rename,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import metadata from "../package.json" with { type: "json" };
import {
  hostPlatform,
  runtimeFiles,
  runtimeVersion
} from "../src/lean-version.ts";
import { runtimeNotices } from "./runtime-notices.ts";

assert.ok(hostPlatform);
const { name, os, cpu } = hostPlatform;
const source = await realpath(process.argv[2]);
const destination = path.resolve(process.argv[3]);
await mkdir(destination, { recursive: true });
await using stage = await mkdtempDisposable(path.join(destination, "build-"));
const root = stage.path;
const files = new Set([
  "LICENSE",
  "LICENSES",
  "bin/cadical",
  "bin/leantar",
  ...runtimeFiles
]);
await cp(source, root, {
  recursive: true,
  dereference: true,
  filter: async (file) => {
    const entry = path.relative(source, file);
    if (["", "bin", "lib"].includes(entry)) {
      return true;
    }
    if (
      !files.has(entry) &&
      !/^lib\/lean(?:\/|$)/u.test(entry) &&
      !/^lib\/lib(?:c\+\+|c\+\+abi|unwind|gcc_s|atomic)\.so(?:\.\d+)*$/u.test(
        entry
      )
    ) {
      return false;
    }
    const target = await realpath(file);
    assert.ok(target.startsWith(`${source}${path.sep}`));
    const info = await stat(target);
    return (
      info.isDirectory() ||
      (info.isFile() &&
        (files.has(entry) ||
          /\.(?:ir(?:\.sig)?|olean(?:\.private|\.server)?|dylib|so(?:\.\d+)*)$/u.test(
            entry
          )))
    );
  }
});
await Promise.all(
  [...files].map(async (file) => {
    const info = await stat(path.join(root, file));
    assert.ok(info.isFile() && info.size > 0, file);
  })
);
await writeFile(
  path.join(root, "NOTICE"),
  await runtimeNotices(source, hostPlatform)
);
await writeFile(
  path.join(root, "package.json"),
  JSON.stringify({
    name,
    version: runtimeVersion,
    os: [os],
    cpu: [cpu],
    ...(os === "linux" && { libc: ["glibc"] }),
    license: "SEE LICENSE IN LICENSES",
    repository: metadata.repository,
    description: `Lean, Lake, and the Lean kernel checker for ${os} ${cpu}.`
  })
);
const filename = execFileSync("npm", ["pack", "--ignore-scripts", "--silent"], {
  cwd: root,
  encoding: "utf-8"
}).trim();
const artifact = path.join(destination, `${path.basename(name)}.tgz`);
await rename(path.join(root, filename), artifact);
const hash = createHash("sha512");
await pipeline(createReadStream(artifact), hash);
const { size } = await stat(artifact);
console.log(
  JSON.stringify({
    name,
    version: runtimeVersion,
    size,
    integrity: `sha512-${hash.digest("base64")}`
  })
);
