import { execFileSync } from "node:child_process";
import { cp, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import mcp from "../apps/mcp/package.json" with { type: "json" };
import { build } from "./build.ts";
import { stageWorkspace } from "./stage-workspace.ts";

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
  await stageWorkspace(workspace);
  const dist = path.join(workspace, "dist");
  await build(dist);
  const clients = [
    ["apps/mcp", artifact, "README.md"],
    ["apps/cli", cli, "docs/cli.md"],
    [".", plugin, "docs/lean-plugin.md"]
  ] as const;
  await Promise.all(
    clients.map(async ([project, output, readme]) => {
      if (output === undefined) {
        return;
      }
      const cwd = path.join(workspace, project);
      await Promise.all([
        ...(project === "."
          ? []
          : [cp(dist, path.join(cwd, "dist"), { recursive: true })]),
        cp("LICENSE", path.join(cwd, "LICENSE")),
        cp(readme, path.join(cwd, "README.md")),
        ...(project === "apps/cli"
          ? []
          : [
              cp(
                "assets/verification.html",
                path.join(cwd, "assets", "verification.html")
              ),
              cp("docs/macos.md", path.join(cwd, "docs", "macos.md"))
            ])
      ]);
      if (runtime === "managed" && project === "apps/mcp") {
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
      execFileSync("pnpm", ["pack", "--out", path.resolve(output)], {
        cwd,
        timeout
      });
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
