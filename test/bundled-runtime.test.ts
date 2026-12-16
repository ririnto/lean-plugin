import assert from "node:assert/strict";
import { hash } from "node:crypto";
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import metadata from "../package.json" with { type: "json" };
import { packMain } from "../scripts/pack-main.ts";
import { packRuntimePackage } from "../scripts/pack-runtime-package.ts";
import {
  hostPlatform,
  runtimePackage,
  leanVersion,
  runtimeManifest
} from "../src/lean-version.ts";
import { installPackage } from "./support/install.ts";
import { checkTool, withInstalledClient } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { writeToolchain } from "./support/staging.ts";

await test(
  "both installed MCP tools use the matching runtime outside the Lake project",
  { skip: process.platform !== "darwin" && sandboxSkip(), timeout: 120_000 },
  async () => {
    await using directory = await mkdtempDisposable(
      path.join(tmpdir(), "lean-runtime-")
    );
    const root = directory.path;
    const sources = ["Init", "Std", "Lean", "Lake"]
      .flatMap((module) =>
        ["olean", "olean.private", "olean.server", "ir", "ir.sig"].map(
          (extension) => `${module}.${extension}\n`
        )
      )
      .join("");
    const source = path.join(root, "package");
    await mkdir(source);
    await writeFile(path.join(source, "modules.ltar"), sources);
    await Promise.all(
      ["LICENSE", "LICENSES"].map(async (license) => {
        await writeFile(path.join(root, license), "fixture");
      })
    );
    await packRuntimePackage(root, root, source, runtimePackage, "fixture", {});
    const command = await installPackage(
      root,
      60_000,
      await packMain(path.join(root, "lean-plugin-mcp.tgz")),
      path.join(root, "runtime.tgz")
    );
    const home = path.join(root, "empty home");
    const project = path.join(root, "assets", "Proof α");
    await mkdir(home);
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, "lakefile.toml"), 'name = "Proof"\n');
    await writeFile(path.join(project, "lake-manifest.json"), "{}\n");
    await writeFile(
      path.join(project, "Proof.lean"),
      "example : True := trivial\n"
    );
    assert.ok(hostPlatform);
    const { name } = hostPlatform;
    const modules = path.join(root, "node_modules");
    const runtime = await writeToolchain(
      path.join(root, "store", name),
      "#!/bin/sh\nprintf 'bundled %s\\n' \"$1\"\n"
    );
    await symlink(runtime, path.join(modules, name), "dir");
    const shared = path.join(modules, runtimePackage.name);
    const sharedManifest = path.join(shared, "package.json");
    const sharedMetadata = await readFile(sharedManifest, "utf-8");
    const archive = path.join(shared, "modules.ltar");
    const manifest = {
      ...runtimeManifest(hostPlatform),
      leanModulesSha512: hash("sha512", sources)
    };
    const child = path.join(runtime, "package.json");
    await writeFile(child, JSON.stringify(manifest));
    await mkdir(path.join(runtime, "lib"));
    await writeFile(
      path.join(runtime, "bin", "leantar"),
      `#!/bin/sh
set -eu
mkdir -p lib/lean
while IFS= read -r file; do
  printf fixture > "lib/lean/$file"
done < modules.ltar
printf 0 > modules.trace
`,
      { mode: 0o755 }
    );
    await Promise.all(
      ["leanchecker", "leanexport", "leanir", "cadical"].map(async (tool) => {
        await writeFile(
          path.join(runtime, "bin", tool),
          "#!/bin/sh\nexit 0\n",
          {
            mode: 0o755
          }
        );
      })
    );
    const check = async (expected: string, override?: string) => {
      await withInstalledClient(
        {
          name: "bundled-runtime",
          transport: {
            command: process.execPath,
            args: [command],
            cwd: project,
            env: {
              HOME: home,
              PATH: "",
              ...(override === undefined ? {} : { LEAN_SYSROOT: override })
            }
          }
        },
        async (client) => {
          const [diagnostics, proof] = await Promise.all([
            checkTool(client, "Proof.lean", 10_000),
            checkTool(client, undefined, 10_000)
          ]);
          assert.equal(diagnostics.status, expected, diagnostics.output);
          assert.equal(proof.status, expected, proof.output);
          if (expected === "passed") {
            assert.equal(diagnostics.output, "bundled lean");
            assert.equal(proof.output, "bundled check");
          }
        }
      );
    };
    await check("passed");
    await check("unavailable", "relative");
    await writeFile(
      child,
      JSON.stringify({ ...manifest, version: metadata.version })
    );
    await check("unavailable");
    await writeFile(child, JSON.stringify(manifest));
    await writeFile(
      sharedManifest,
      JSON.stringify({ ...runtimeManifest(runtimePackage), version: "0.0.1" })
    );
    await check("unavailable");
    await writeFile(sharedManifest, sharedMetadata);
    await writeFile(archive, `${sources}extra.olean\n`);
    await check("unavailable");
    const incomplete = sources.replace("Std.olean.private\n", "");
    await writeFile(archive, incomplete);
    await writeFile(
      child,
      JSON.stringify({
        ...manifest,
        leanModulesSha512: hash("sha512", incomplete)
      })
    );
    await check("unavailable");
    await writeFile(child, JSON.stringify(manifest));
    await rm(archive);
    await check("unavailable");
    await writeFile(archive, sources);
    await rm(path.join(runtime, "bin", "leanchecker"));
    await check("unavailable");
    await rm(path.join(modules, name));
    await writeToolchain(
      path.join(
        home,
        ".local/share/lean-plugin",
        `lean-${leanVersion}-${process.platform}${process.arch === "arm64" ? "_aarch64" : ""}`
      ),
      "#!/bin/sh\nprintf 'stale installation\\n'\n"
    );
    await check("unavailable");
  }
);
