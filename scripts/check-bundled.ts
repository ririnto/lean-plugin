import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod/v4";

import { verifyInstalledRuntime } from "../.github/scripts/runtime-release.ts";
import metadata from "../package.json" with { type: "json" };
import {
  hostPlatform,
  runtimeDependencies,
  runtimeVersion
} from "../src/lean-version.ts";
import { checkTool, withInstalledClient } from "../test/support/mcp.ts";

const [manager, archive, ...runtimes] = process.argv.slice(2);
assert.ok(manager === "npm" || manager === "pnpm");
assert.ok(hostPlatform);
if (process.env.PLATFORM !== undefined) {
  assert.equal(hostPlatform.name, `${metadata.name}-${process.env.PLATFORM}`);
}
await using directory = await mkdtempDisposable(
  path.join(tmpdir(), "lean-mcp-install-")
);
const root = directory.path;
const home = path.join(root, "empty home");
const project = path.join(root, "assets", "Proof α");
const overrides = Object.fromEntries(
  runtimes.map((file) => [
    `@lean-mcp/${path.basename(file, ".tgz")}`,
    pathToFileURL(file).href
  ])
);
await writeFile(
  path.join(root, "package.json"),
  JSON.stringify({
    private: true,
    devDependencies: { [metadata.name]: pathToFileURL(archive).href },
    ...(manager === "npm" && { overrides })
  })
);
if (manager === "pnpm" && runtimes.length > 0) {
  await writeFile(
    path.join(root, "pnpm-workspace.yaml"),
    JSON.stringify({ overrides })
  );
}
execFileSync(manager, ["install", "--ignore-scripts"], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" }
});
if (manager === "npm" && runtimes.length === 0) {
  assert.ok(process.env.RUNTIME_INTEGRITY !== undefined);
  await verifyInstalledRuntime(
    root,
    hostPlatform,
    process.env.RUNTIME_INTEGRITY
  );
}
await mkdir(home);
await mkdir(project, { recursive: true });
const proof = path.join(project, "Proof.lean");
await writeFile(
  path.join(project, "lakefile.lean"),
  "import Lake\nopen Lake DSL\npackage Proof\n@[default_target] lean_lib Proof\n"
);
await writeFile(
  path.join(project, "lake-manifest.json"),
  JSON.stringify({
    version: "1.2.0",
    name: "Proof",
    packages: [],
    packagesDir: ".lake/packages",
    lakeDir: ".lake"
  })
);
await writeFile(
  path.join(project, "Example.lean"),
  "module\npublic import Std\n#eval (List.range 3).length\n"
);
await writeFile(proof, "theorem one_add_one : 1 + 1 = 2 := rfl\n");
const installed = path.join(root, "node_modules", metadata.name);
assert.partialDeepStrictEqual(
  JSON.parse(await readFile(path.join(installed, "package.json"), "utf-8")),
  {
    name: metadata.name,
    version: metadata.version,
    optionalDependencies: runtimeDependencies
  }
);
const command = await realpath(path.join(installed, metadata.bin["lean-mcp"]));
await withInstalledClient(
  {
    name: "lean-runtime-consumer",
    transport: {
      command: process.execPath,
      args: [command],
      cwd: project,
      env: { HOME: home, PATH: "", LEAN_PLUGIN_ALLOW_PROJECT_SELECTION: "1" }
    }
  },
  async (client) => {
    const diagnostics = await checkTool(client, "Example.lean");
    assert.equal(diagnostics.status, "passed", diagnostics.output);
    const accepted = await checkTool(client);
    assert.equal(accepted.status, "passed", accepted.output);
    assert.match(accepted.output, /Lean default kernel accepts/u);
    const other = path.join(root, "assets", "Rejected proof β");
    await cp(project, other, { recursive: true });
    await writeFile(
      path.join(other, "Proof.lean"),
      "theorem impossible : 1 + 1 = 3 := by sorry\n"
    );
    const rejected = await client.callTool(
      { name: "lean_verify", arguments: { project: other } },
      { timeout: 300_000 }
    );
    assert.equal(rejected.isError, true);
    z.object({
      status: z.literal("failed"),
      project: z.literal(await realpath(other)),
      output: z.string().regex(/sorryAx|sorry/u)
    }).parse(rejected.structuredContent);
    await writeFile(proof, "theorem broken : 1 + 1 = 3 := rfl\n");
    const broken = await checkTool(client);
    assert.equal(broken.status, "failed", broken.output);
    assert.equal(broken.project, await realpath(project));
    assert.doesNotMatch(broken.output, /Lean default kernel accepts/u);
  }
);
console.log(
  `${manager} verified ${hostPlatform.name}@${runtimeVersion} through MCP`
);
if (manager === "npm" && process.env.CHECK_SOURCE === "true") {
  const runtime = createRequire(command).resolve(
    `${hostPlatform.name}/package.json`
  );
  const options = {
    env: { ...process.env, LEAN_SYSROOT: path.dirname(runtime) },
    stdio: "inherit"
  } as const;
  if (process.platform === "linux") {
    execFileSync("pnpm", ["exec", "run-p", "check:!(test)"], options);
    execFileSync(process.execPath, ["scripts/check-linux-proof.ts"], options);
  } else {
    execFileSync("pnpm", ["run", "check"], options);
  }
}
