import { execFileSync } from "node:child_process";
import { chmod, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { runtimeMetadata } from "../src/runtime-metadata.ts";

export const build = async (outDir: string, runtime = false) => {
  execFileSync(
    "pnpm",
    [
      "exec",
      "tsc",
      "-p",
      runtime ? "src/tsconfig.runtime.json" : "src/tsconfig.build.json",
      "--outDir",
      outDir
    ],
    { stdio: "inherit" }
  );
  await writeFile(
    path.join(outDir, "runtime-metadata.js"),
    `export const runtimeMetadata = ${JSON.stringify(runtimeMetadata)};\n`
  );
  await Promise.all(
    (runtime ? ["lean", "lake"] : ["cli", "plugin", "server"]).map(
      async (bin) => {
        await chmod(path.join(outDir, `${bin}.js`), 0o755);
      }
    )
  );
  if (!runtime) {
    await rm(path.join(outDir, "lean-skills"), {
      recursive: true,
      force: true
    });
    execFileSync("tar", ["-xzf", "assets/lean-skills.tar.gz", "-C", outDir], {
      stdio: "inherit"
    });
  }
};

if (import.meta.main) {
  await build(path.resolve(process.argv[2] ?? "dist"));
}
