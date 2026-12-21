import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { checkPayloadSize } from "../.github/scripts/npm-payload.ts";
import type { RuntimePackage } from "../packages/runtime/src/lean-version.ts";
import { runtimeVersion } from "../packages/runtime/src/lean-version.ts";
import { build } from "./build.ts";

export const sha512 = async (file: string, encoding: "base64" | "hex") => {
  const hash = createHash("sha512");
  await pipeline(createReadStream(file), hash);
  return hash.digest(encoding);
};

export const packRuntimePackage = async (
  source: string,
  destination: string,
  root: string,
  target: RuntimePackage,
  notice: string,
  leanModulesSha512?: string
) => {
  const { name } = target;
  const manifest = path.join(root, "package.json");
  const metadata: unknown = JSON.parse(await readFile(manifest, "utf-8"));
  assert.ok(
    metadata !== null &&
      typeof metadata === "object" &&
      !Array.isArray(metadata)
  );
  assert.ok("name" in metadata && metadata.name === name);
  assert.ok("version" in metadata && typeof metadata.version === "string");
  if ("part" in target) {
    assert.ok(
      "description" in metadata && typeof metadata.description === "string"
    );
    await writeFile(
      path.join(root, "README.md"),
      `# ${name}\n\n${metadata.description}\n\nInstall \`@lean-plugin/runtime@${runtimeVersion}\` to run Lean and Lake. The runtime verifies both module archives together before extraction.\n`
    );
  } else if ("os" in target) {
    assert.ok(leanModulesSha512 !== undefined);
    await writeFile(
      manifest,
      JSON.stringify({ ...metadata, leanModulesSha512 })
    );
  } else {
    await build(path.join(root, "dist"), true);
    await cp("docs/runtime.md", path.join(root, "README.md"));
    await cp("LICENSE", path.join(root, "RUNTIME-LICENSE"));
  }
  await Promise.all(
    ["LICENSE", "LICENSES"].map(async (file) => {
      await cp(path.join(source, file), path.join(root, file));
    })
  );
  await writeFile(path.join(root, "NOTICE"), notice);
  const artifact = path.join(destination, `${path.basename(name)}.tgz`);
  execFileSync(
    "bun",
    ["pm", "pack", "--ignore-scripts", "--quiet", "--filename", artifact],
    { cwd: root, stdio: "inherit" }
  );
  const contents = execFileSync("tar", [
    "-xOzf",
    artifact,
    "package/package.json"
  ]);
  const { size } = await stat(artifact);
  checkPayloadSize(size, contents.length);
  const integrity = `sha512-${await sha512(artifact, "base64")}`;
  console.log(
    JSON.stringify({ name, version: metadata.version, size, integrity })
  );
  return integrity;
};
