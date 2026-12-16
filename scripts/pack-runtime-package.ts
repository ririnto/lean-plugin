import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtempDisposable,
  rename,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { checkPayloadSize } from "../.github/scripts/npm-payload.ts";
import metadata from "../package.json" with { type: "json" };
import type { RuntimePackage } from "../src/lean-version.ts";
import {
  runtimeFiles,
  runtimeManifest,
  runtimeVersion
} from "../src/lean-version.ts";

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
  manifest: Record<string, string>
) => {
  const { name } = target;
  if ("part" in target) {
    await writeFile(
      path.join(root, "README.md"),
      `# ${name}\n\n${manifest.description}\n\nInstall \`@lean-plugin/runtime@${runtimeVersion}\` to run Lean and Lake. The runtime verifies both module archives together before extraction.\n`
    );
  } else if (!("os" in target)) {
    await using compiled = await mkdtempDisposable(
      path.join(destination, "compiled-")
    );
    execFileSync(
      "pnpm",
      [
        "exec",
        "tsc",
        "-p",
        "src/tsconfig.runtime.json",
        "--outDir",
        compiled.path
      ],
      { stdio: "inherit" }
    );
    await mkdir(path.join(root, "dist"));
    await Promise.all(
      runtimeFiles
        .filter((entry) => entry.startsWith("dist/"))
        .map(async (file) => {
          await cp(
            path.join(compiled.path, path.basename(file)),
            path.join(root, file)
          );
        })
    );
    await Promise.all(
      ["lean", "lake"].map(async (bin) => {
        await chmod(path.join(root, "dist", `${bin}.js`), 0o755);
      })
    );
    await cp("docs/runtime.md", path.join(root, "README.md"));
    await cp("LICENSE", path.join(root, "RUNTIME-LICENSE"));
  }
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
  const artifact = path.join(destination, `${path.basename(name)}.tgz`);
  await rename(path.join(root, filename), artifact);
  const { size } = await stat(artifact);
  checkPayloadSize(size, Buffer.byteLength(contents));
  const integrity = `sha512-${await sha512(artifact, "base64")}`;
  console.log(
    JSON.stringify({ name, version: runtimeVersion, size, integrity })
  );
  return integrity;
};
