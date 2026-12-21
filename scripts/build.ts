import { execFileSync } from "node:child_process";
import { chmod, cp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import cli from "../apps/cli/package.json" with { type: "json" };
import plugin from "../package.json" with { type: "json" };
import { runtimeMetadata } from "../packages/runtime/src/runtime-metadata.ts";

const cliSource = "apps/cli/src";
const mcpSource = "apps/mcp/src";

export const build = async (outDir: string, runtime = false) => {
  execFileSync(
    "bun",
    [
      "run",
      "tsc",
      "-p",
      runtime ? "packages/runtime/tsconfig.build.json" : "tsconfig.build.json",
      "--outDir",
      outDir
    ],
    { stdio: "inherit" }
  );
  await writeFile(
    path.join(
      outDir,
      runtime
        ? "runtime-metadata.js"
        : "packages/runtime/src/runtime-metadata.js"
    ),
    `export const runtimeMetadata = ${JSON.stringify(runtimeMetadata)};\n`
  );
  if (!runtime) {
    await mkdir(path.join(outDir, "commands"), { recursive: true });
    await Promise.all([
      writeFile(
        path.join(outDir, "cli.js"),
        `export { runCheck, runNative } from "./${cliSource}/cli.js";\n`
      ),
      writeFile(
        path.join(outDir, "server.js"),
        `#!/usr/bin/env node\nimport "./${mcpSource}/server.js";\n`
      ),
      cp(
        path.join(outDir, mcpSource, "commands/lean-mcp.js"),
        path.join(outDir, "commands/lean-mcp.js")
      ),
      ...Object.values(cli.bin).map(async (bin) => {
        const file = bin.slice("dist/".length);
        await cp(path.join(outDir, cliSource, file), path.join(outDir, file));
      })
    ]);
    await rm(path.join(outDir, "lean-skills"), {
      recursive: true,
      force: true
    });
    execFileSync("tar", ["-xzf", "assets/lean-skills.tar.gz", "-C", outDir], {
      stdio: "inherit"
    });
  }
  await Promise.all(
    (runtime
      ? ["lean.js", "lake.js"]
      : [
          "server.js",
          ...new Set(
            Object.values(plugin.bin).map((bin) => bin.slice("dist/".length))
          )
        ]
    ).map(async (bin) => {
      await chmod(path.join(outDir, bin), 0o755);
    })
  );
};

if (import.meta.main) {
  await build(path.resolve(process.argv[2] ?? "dist"));
}
