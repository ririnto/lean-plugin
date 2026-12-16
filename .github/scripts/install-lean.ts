import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";

import { z } from "zod/v4";

import { hostPlatform, leanVersion } from "../../src/lean-version.ts";

assert.ok(hostPlatform && process.env.RUNNER_TEMP !== undefined);
const pin = await readFile("lean-toolchain", "utf-8");
const tag = /^leanprover\/lean4:(?<tag>nightly-\d{4}-\d{2}-\d{2})$/u.exec(
  pin.trim()
)?.groups?.tag;
assert.ok(tag !== undefined);
assert.ok(leanVersion.endsWith(`-${tag}`));
const asset = `${hostPlatform.release}.tar.zst`;
const url = `https://github.com/leanprover/lean4-nightly/releases/download/${tag}/${asset}`;
const release = z
  .object({
    tag_name: z.literal(tag),
    draft: z.literal(false),
    assets: z.array(z.looseObject({ name: z.string() }))
  })
  .parse(
    JSON.parse(
      execFileSync(
        "gh",
        ["api", `repos/leanprover/lean4-nightly/releases/tags/${tag}`],
        { encoding: "utf-8" }
      )
    )
  );
const matches = release.assets.filter(({ name }) => name === asset);
assert.equal(matches.length, 1, `Expected one official asset named ${asset}`);
const { digest: expected, size } = z
  .object({
    state: z.literal("uploaded"),
    browser_download_url: z.literal(url),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    size: z.int().positive()
  })
  .parse(matches[0]);
const archive = path.join(process.env.RUNNER_TEMP, asset);
const target = path.join(process.env.RUNNER_TEMP, "lean");
execFileSync(
  "curl",
  [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--proto",
    "=https",
    "--retry",
    "3",
    "--output",
    archive,
    url
  ],
  { stdio: "inherit" }
);
const digest = createHash("sha256");
await pipeline(createReadStream(archive), digest);
const info = await stat(archive);
assert.equal(info.size, size);
assert.equal(`sha256:${digest.digest("hex")}`, expected);
await mkdir(target);
const tar = spawn(
  "tar",
  [
    ...(hostPlatform.os === "linux" ? ["--ignore-zeros"] : []),
    "-xf",
    "-",
    "--directory",
    target,
    "--strip-components=1"
  ],
  {
    stdio: ["pipe", "inherit", "inherit"]
  }
);
await Promise.all([
  once(tar, "close"),
  pipeline(createReadStream(archive), createZstdDecompress(), tar.stdin)
]);
assert.equal(tar.exitCode, 0, "Could not extract the verified nightly");
await rm(archive);
