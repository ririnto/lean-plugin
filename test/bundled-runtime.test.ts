import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import {
  cp,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import metadata from "../apps/mcp/package.json" with { type: "json" };
import {
  hostPlatform,
  moduleFiles,
  moduleHeader,
  nativeFiles,
  runtimeAlias,
  runtimePackage,
  runtimeParts,
  leanVersion,
  runtimeManifest,
  runtimeVersion
} from "../packages/runtime/src/lean-version.ts";
import { packMain } from "../scripts/pack-main.ts";
import { packRuntimePackage } from "../scripts/pack-runtime-package.ts";
import { stageWorkspace } from "../scripts/stage-workspace.ts";
import { installPackage, runCommand } from "./support/install.ts";
import { checkTool, withInstalledClient } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { writeToolchain } from "./support/staging.ts";

const archiveBytes = (body: string) =>
  Buffer.concat([moduleHeader, Buffer.from(body)]);

await test(
  "the Bun runtime packer preserves both module archive parts and their digest",
  { skip: !hostPlatform, timeout: 30_000 },
  async () => {
    assert.ok(hostPlatform);
    await using directory = await mkdtempDisposable(
      path.join(tmpdir(), "lean-runtime-pack-")
    );
    const source = path.join(directory.path, "source");
    const destination = path.join(directory.path, "packages");
    const archive = path.join(directory.path, "modules.ltar");
    const preload = path.join(directory.path, "notices.mjs");
    const first = archiveBytes("first module");
    const tail = Buffer.concat([
      Buffer.from("lib/lean/Lean/Environment.olean\0"),
      Buffer.alloc(4096, 0x5a)
    ]);
    const original = Buffer.concat([first, tail]);
    const commands = new Map([
      [
        "bin/lean",
        `echo 'Lean (version ${leanVersion}, fixture, commit ${"0".repeat(40)}, fixture)'`
      ],
      ["bin/leantar", 'exec cp "$LEAN_TEST_MODULE_ARCHIVE" "$1"']
    ]);
    await Promise.all(
      ["bin", "lib/lean"].map(async (folder) => {
        await mkdir(path.join(source, folder), { recursive: true });
      })
    );
    await Promise.all([
      ...["LICENSE", "LICENSES", ...moduleFiles].map(async (file) => {
        await writeFile(path.join(source, file), "fixture");
      }),
      ...nativeFiles.map(async (file) => {
        await writeFile(
          path.join(source, file),
          `#!/bin/sh\n${commands.get(file) ?? "exit 0"}\n`,
          { mode: 0o755 }
        );
      }),
      writeFile(archive, original),
      writeFile(
        preload,
        `const lock = { nodes: Object.fromEntries(
  ["nixpkgs-old", "nixpkgs-older"].map(name => [
    name, { locked: { url: "fixture." + "0".repeat(40) + "/nixexprs.tar.xz" } }
  ])
) };
const notices = {
  "CMakeLists.txt": "microsoft/mimalloc GIT_BRANCH fixture GIT_TAG v1.2.3\\nset(LEANTAR_VERSION v1.2.3)",
  "build-template.yml": "LIBUV_SRC_VERSION: 1.2.3\\nOPENSSL_SRC_VERSION: 1.2.3",
  "ci.yml": "lean-llvm/releases/download/1.2.3-fixture",
  "flake.lock": JSON.stringify(lock),
  "default.nix": 'let version = "7.5.0";'
};
globalThis.fetch = async url =>
  new Response(notices[new URL(url).pathname.split("/").at(-1)] ?? "fixture");
`
      )
    ]);
    await runCommand(
      "bun",
      ["--preload", preload, "scripts/pack-runtime.ts", source, destination],
      {
        env: { ...process.env, LEAN_TEST_MODULE_ARCHIVE: archive },
        timeout: 25_000
      }
    );
    const member = (name: string, file: string) =>
      execFileSync("tar", [
        "-xOzf",
        path.join(destination, `${path.basename(name)}.tgz`),
        `package/${file}`
      ]);
    const parts = runtimeParts.map(({ name }) => member(name, "modules.ltar"));
    assert.deepEqual(
      parts.map((part) => part.length),
      [first.length, moduleHeader.length + tail.length]
    );
    assert.deepEqual(parts[0], first);
    assert.deepEqual(parts[1], Buffer.concat([moduleHeader, tail]));
    const joined = Buffer.concat([
      parts[0],
      parts[1].subarray(moduleHeader.length)
    ]);
    assert.deepEqual(joined, original);
    assert.partialDeepStrictEqual(
      JSON.parse(member(hostPlatform.name, "package.json").toString("utf-8")),
      { leanModulesSha512: hash("sha512", joined) }
    );
  }
);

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
    const workspace = path.join(root, "workspace");
    await stageWorkspace(workspace);
    const boundary = sources.indexOf("Lean.olean\n");
    const first = sources.slice(0, boundary);
    const second = sources.slice(boundary);
    await Promise.all(
      ["LICENSE", "LICENSES"].map(async (license) => {
        await writeFile(path.join(root, license), "fixture");
      })
    );
    await packRuntimePackage(
      root,
      root,
      path.join(workspace, "packages/runtime"),
      runtimePackage,
      "fixture"
    );
    await Array.fromAsync(runtimeParts, async (target) => {
      const part = path.join(workspace, "packages", path.basename(target.name));
      await writeFile(
        path.join(part, "modules.ltar"),
        archiveBytes(target.part === 1 ? first : second)
      );
      await packRuntimePackage(root, root, part, target, "fixture");
    });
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
      "#!/bin/sh\nprintf 'bundled %s\\n' \"$1\"\n",
      `#!/bin/sh
if [ "$1" = --print-prefix ]; then
  printf '%s\\n' "$LEAN_SYSROOT"
else
  printf 'Lean (version ${leanVersion}, stub)\\n'
fi
`
    );
    await symlink(runtime, path.join(modules, name), "dir");
    const shared = path.join(modules, runtimeAlias);
    const sharedManifest = path.join(shared, "package.json");
    const sharedMetadata = await readFile(sharedManifest, "utf-8");
    const archive = path.join(modules, runtimeParts[0].name, "modules.ltar");
    const otherPart = path.join(modules, runtimeParts[1].name);
    const partManifest = path.join(otherPart, "package.json");
    const partMetadata = await readFile(partManifest);
    const otherArchive = path.join(otherPart, "modules.ltar");
    const manifest = {
      ...runtimeManifest(hostPlatform),
      leanModulesSha512: hash("sha512", archiveBytes(sources))
    };
    const child = path.join(runtime, "package.json");
    await writeFile(child, JSON.stringify(manifest));
    await mkdir(path.join(runtime, "lib"));
    const leantar = path.join(runtime, "bin", "leantar");
    const extract = `#!/bin/sh
set -eu
mkdir -p lib/lean
tail -c +${moduleHeader.length + 1} modules.ltar | while IFS= read -r file; do
  printf fixture > "lib/lean/$file"
done
printf 0 > modules.trace
`;
    await writeFile(leantar, extract, { mode: 0o755 });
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
    const cache = path.join(home, "cache");
    const key = path.join(
      cache,
      "lean-plugin",
      `${runtimeVersion}-${hostPlatform.platform}-${manifest.leanModulesSha512}`
    );
    await mkdir(key, { recursive: true, mode: 0o700 });
    await symlink(String(process.pid), `${key}.0.lock`);
    const args = [path.join(modules, ".bin/lean"), "--print-prefix"];
    const options = {
      cwd: root,
      env: { HOME: home, PATH: "", XDG_CACHE_HOME: cache },
      timeout: 10_000
    };
    const prefix = async () => {
      const result = await runCommand(process.execPath, args, options);
      return result.stdout.trim();
    };
    await writeFile(
      leantar,
      "#!/bin/sh\nprintf partial > .lean-cache.ready\nprintf started > extracting\nexec /bin/sleep 2\n"
    );
    const interrupted = spawn(process.execPath, args, options);
    const exited = once(interrupted, "exit");
    const waitForExtraction = async (): Promise<void> => {
      const files = await readdir(key, { recursive: true });
      if (files.some((file) => file.endsWith("/extracting"))) {
        return;
      }
      assert.equal(interrupted.exitCode, null);
      assert.equal(interrupted.signalCode, null);
      await delay(25);
      await waitForExtraction();
    };
    try {
      await waitForExtraction();
    } finally {
      interrupted.kill("SIGKILL");
      await exited;
    }
    await writeFile(leantar, extract);
    const [initial, concurrent] = await Promise.all([prefix(), prefix()]);
    assert.equal(initial, concurrent);
    assert.equal(await prefix(), initial);
    const files = await readdir(key, { recursive: true });
    assert.ok(!files.some((file) => file.endsWith("/extracting")));
    assert.ok(!files.some((file) => file.endsWith("/.lean-cache.ready")));
    await rm(path.join(initial, "bin/cadical"));
    const [fixed, duplicate] = await Promise.all([prefix(), prefix()]);
    assert.equal(fixed, duplicate);
    assert.equal(
      await readFile(path.join(fixed, "bin/cadical"), "utf-8"),
      "#!/bin/sh\nexit 0\n"
    );
    await writeFile(path.join(fixed, "lib/lean/Std.olean"), "damaged");
    const repaired = await prefix();
    assert.equal(
      await readFile(path.join(repaired, "lib/lean/Std.olean"), "utf-8"),
      "fixture"
    );
    const handles = path.join(root, "runtime-handles.ts");
    await cp(new URL("support/runtime-handles.ts", import.meta.url), handles);
    await runCommand(process.execPath, [handles], options);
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
    await writeFile(
      partManifest,
      JSON.stringify({ ...runtimeManifest(runtimeParts[1]), version: "0.0.1" })
    );
    await check("unavailable");
    await writeFile(partManifest, partMetadata);
    await writeFile(otherArchive, archiveBytes(`${second}extra.olean\n`));
    await assert.rejects(prefix(), /archive integrity mismatch/u);
    await check("unavailable");
    await writeFile(otherArchive, archiveBytes(second));
    await writeFile(archive, archiveBytes(`${first}extra.olean\n`));
    await check("unavailable");
    const incomplete = first.replace("Std.olean.private\n", "");
    await writeFile(archive, archiveBytes(incomplete));
    await writeFile(
      child,
      JSON.stringify({
        ...manifest,
        leanModulesSha512: hash("sha512", archiveBytes(incomplete + second))
      })
    );
    await check("unavailable");
    await writeFile(child, JSON.stringify(manifest));
    await rm(archive);
    await check("unavailable");
    await writeFile(archive, archiveBytes(first));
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
