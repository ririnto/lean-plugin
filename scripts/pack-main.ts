import { execFile } from "node:child_process";
import { cp, mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CustomPromisify } from "node:util";
import { promisify } from "node:util";

import mcp from "../apps/mcp/package.json" with { type: "json" };
import { build } from "./build.ts";
import { stageWorkspace } from "./stage-workspace.ts";

const command: CustomPromisify<typeof execFile.__promisify__> = execFile;
const execute = promisify(command);

export const packMain = async (
  artifact: string,
  runtime: "managed" | "npm" = "npm",
  timeout = 60_000,
  cli?: string,
  plugin?: string
) => {
  await using stage = await mkdtempDisposable(
    path.join(tmpdir(), "lean-plugin-pack-")
  );
  const workspace = stage.path;
  const product = await stageWorkspace(workspace);
  const dist = path.join(workspace, "dist");
  await build(dist);
  const mcpDirectory = path.join(workspace, "apps/mcp");
  const clients = [
    [mcpDirectory, artifact, "README.md"],
    [path.join(workspace, "apps/cli"), cli, "docs/cli.md"],
    [product, plugin, "docs/lean-plugin.md"]
  ] as const;
  await Promise.all(
    clients.map(async ([cwd, output, readme]) => {
      if (output === undefined) {
        return;
      }
      if (cwd === product) {
        await mkdir(path.join(cwd, "dist"));
      }
      await Promise.all([
        cwd === product
          ? cp(path.join(dist, "commands"), path.join(cwd, "dist/commands"), {
              recursive: true
            })
          : cp(dist, path.join(cwd, "dist"), { recursive: true }),
        cp("LICENSE", path.join(cwd, "LICENSE")),
        cp(readme, path.join(cwd, "README.md")),
        ...(cwd === mcpDirectory
          ? [
              cp(
                "assets/verification.html",
                path.join(cwd, "assets", "verification.html")
              ),
              cp("docs/macos.md", path.join(cwd, "docs", "macos.md"))
            ]
          : [])
      ]);
      if (runtime === "managed" && cwd === mcpDirectory) {
        await writeFile(
          path.join(cwd, "package.json"),
          JSON.stringify({
            ...mcp,
            dependencies: {
              "@modelcontextprotocol/server":
                mcp.dependencies["@modelcontextprotocol/server"],
              zod: mcp.dependencies.zod
            }
          })
        );
      }
      await execute(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--filename", path.resolve(output)],
        { cwd, timeout }
      );
    })
  );
  return artifact;
};

if (import.meta.main) {
  await packMain(
    path.resolve(process.argv[2]),
    "npm",
    60_000,
    process.argv[3],
    process.argv[4]
  );
}
