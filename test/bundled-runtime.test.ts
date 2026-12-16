import assert from "node:assert/strict";
import {
  mkdir,
  mkdtempDisposable,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import metadata from "../package.json" with { type: "json" };
import { packMain } from "../scripts/pack-main.ts";
import { leanVersion } from "../src/lean-version.ts";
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
    const command = await installPackage(
      root,
      60_000,
      await packMain(path.join(root, "lean-mcp.tgz"))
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
    const version = "4.38.0-nightly-2026-12-09";
    const linux = process.platform === "linux";
    const name = `${metadata.name}-${process.platform}-${process.arch}${linux ? "-gnu" : ""}`;
    const modules = path.join(root, "node_modules");
    const runtime = await writeToolchain(
      path.join(root, "store", name),
      "#!/bin/sh\nprintf 'bundled %s\\n' \"$1\"\n"
    );
    await symlink(runtime, path.join(modules, name), "dir");
    const manifest = {
      name,
      version,
      os: [process.platform],
      cpu: [process.arch],
      ...(linux && { libc: ["glibc"] })
    };
    const child = path.join(runtime, "package.json");
    await writeFile(child, JSON.stringify(manifest));
    const lib = path.join(runtime, "lib", "lean");
    await mkdir(lib, { recursive: true });
    await Promise.all(
      ["Init", "Std", "Lean", "Lake"].flatMap((module) =>
        ["olean", "olean.private", "olean.server", "ir"].map(
          async (extension) => {
            await writeFile(
              path.join(lib, `${module}.${extension}`),
              "fixture"
            );
          }
        )
      )
    );
    await Promise.all(
      ["leanchecker", "leanexport", "leanir"].map(async (tool) => {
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
          const diagnostics = await checkTool(client, "Proof.lean", 10_000);
          assert.equal(diagnostics.status, expected, diagnostics.output);
          const proof = await checkTool(client, undefined, 10_000);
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
    await rm(path.join(lib, "Std.olean.private"));
    await check("unavailable");
    await writeFile(path.join(lib, "Std.olean.private"), "fixture");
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
