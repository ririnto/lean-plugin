import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { z } from "zod/v4";

import { leanVersion } from "../src/lean-version.ts";

const source = async (file: string) => {
  const response = await fetch(`https://raw.githubusercontent.com/${file}`, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000)
  });
  assert.equal(response.status, 200, `Could not load ${file}`);
  const contents = await response.text();
  assert.ok(contents.trim().length > 0, file);
  return contents;
};

const component = (file: string, pattern: RegExp) => {
  const version = pattern.exec(file)?.groups?.version;
  assert.ok(
    version !== undefined,
    `Missing upstream version for ${pattern.source}`
  );
  return version;
};

const gccNotices = async (upstream: string, cpu: string) => {
  const lock = z
    .object({ nodes: z.record(z.string(), z.unknown()) })
    .parse(JSON.parse(await source(`${upstream}/flake.lock`)));
  const { locked } = z
    .object({ locked: z.object({ url: z.string() }) })
    .parse(lock.nodes[cpu === "arm64" ? "nixpkgs-old" : "nixpkgs-older"]);
  const revision = component(
    locked.url,
    /\.(?<version>[a-f0-9]+)\/nixexprs\.tar\.xz$/u
  );
  const recipe = `NixOS/nixpkgs/${revision}/pkgs/development/compilers/gcc/7/default.nix`;
  const gcc = component(
    await source(recipe),
    /let version = "(?<version>\d+\.\d+\.\d+)";/u
  );
  const release = `gcc-mirror/gcc/releases/gcc-${gcc}`;
  return {
    sources: [
      `GCC runtime libraries and their build recipe`,
      `https://ftp.gnu.org/gnu/gcc/gcc-${gcc}/gcc-${gcc}.tar.xz`,
      `https://raw.githubusercontent.com/${recipe}`,
      locked.url
    ],
    files: [`${release}/COPYING3`, `${release}/COPYING.RUNTIME`]
  };
};

export const runtimeNotices = async (
  root: string,
  target: { os: string; cpu: string; release: string }
) => {
  const lean = execFileSync(path.join(root, "bin/lean"), ["--version"], {
    encoding: "utf-8"
  });
  const info =
    /^Lean \(version (?<version>[^,]+), [^,]+, commit (?<revision>[0-9a-f]{40}),/u.exec(
      lean
    )?.groups;
  assert.ok(info);
  assert.equal(info.version, leanVersion);
  const upstream = `leanprover/lean4/${info.revision}`;
  const cmake = await source(`${upstream}/CMakeLists.txt`);
  const build = await source(
    `${upstream}/.github/workflows/build-template.yml`
  );
  const ci = await source(`${upstream}/.github/workflows/ci.yml`);
  const libuv = component(
    build,
    /LIBUV_SRC_VERSION: (?<version>\d+\.\d+\.\d+)/u
  );
  const ssl = component(
    build,
    /OPENSSL_SRC_VERSION: (?<version>\d+\.\d+\.\d+)/u
  );
  const mimalloc = component(
    cmake,
    /microsoft\/mimalloc\s+GIT_BRANCH \S+\s+GIT_TAG (?<version>v[\d.]+)/u
  );
  const leantar = component(
    cmake,
    /set\(LEANTAR_VERSION (?<version>v[\w.-]+)\)/u
  );
  const llvm = component(
    ci,
    /lean-llvm\/releases\/download\/(?<version>\d+\.\d+\.\d+)-/u
  );
  const gcc =
    target.os === "linux"
      ? await gccNotices(upstream, target.cpu)
      : { sources: [], files: [] };
  const unicode = `${upstream}/tests/elab/unicode/LICENSE.txt`;
  const texts = await Array.fromAsync(
    [
      `libuv/libuv/v${libuv}/LICENSE`,
      `libuv/libuv/v${libuv}/LICENSE-extra`,
      `microsoft/mimalloc/${mimalloc}/LICENSE`,
      `openssl/openssl/openssl-${ssl}/LICENSE.txt`,
      `openssl/openssl/openssl-${ssl}/AUTHORS.md`,
      `Kha/leangz/${leantar}/LICENSE`,
      `llvm/llvm-project/llvmorg-${llvm}/libcxx/LICENSE.TXT`,
      ...gcc.files
    ],
    async (file) =>
      `https://raw.githubusercontent.com/${file}\n\n${await source(file)}`
  );
  const origin = [
    `https://github.com/leanprover/lean4-nightly/releases/tag/${leanVersion.slice(leanVersion.indexOf("nightly-"))}`,
    `https://github.com/leanprover/lean4/tree/${info.revision}`,
    "See LICENSE and LICENSES for Lean and the upstream distribution notices.",
    `https://raw.githubusercontent.com/${unicode}\n\n${await source(unicode)}`
  ];
  return {
    native: [
      `Lean ${leanVersion} runtime files from ${target.release}.tar.zst`,
      ...origin,
      `https://github.com/Kha/leangz/blob/${leantar}/Cargo.lock`,
      ...gcc.sources,
      ...texts
    ].join("\n\n"),
    modules: [
      `Compiled Lean ${leanVersion} modules compressed with leantar ${leantar}.`,
      ...origin
    ].join("\n\n")
  };
};
