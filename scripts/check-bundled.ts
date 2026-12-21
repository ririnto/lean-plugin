import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cp,
  lstat,
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  realpath,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { z } from "zod/v4";

import { verifyInstalledRuntime } from "../.github/scripts/runtime-release.ts";
import metadata from "../apps/mcp/package.json" with { type: "json" };
import {
  hostPlatform,
  leanVersion,
  nativeFiles,
  runtimeDependencies,
  runtimeVersion
} from "../packages/runtime/src/lean-version.ts";
import { checkTool, withInstalledClient } from "../test/support/mcp.ts";
import { checkModernStdio } from "../test/support/modern-stdio.ts";
import {
  checkCli,
  checkClients,
  checkNativeTools,
  checkRuntime,
  install,
  manager,
  runtimes,
  writeProof
} from "./check-consumer.ts";

const inventory = async (base: string) => {
  const files = await readdir(path.join(base, "lib/lean"), { recursive: true });
  return files
    .filter((file) =>
      /\.(?:ir(?:\.sig)?|olean(?:\.private|\.server)?)$/u.test(file)
    )
    .toSorted();
};

const permissions = async (file: string) => {
  const info = await lstat(file);
  assert.ok(info.isFile(), file);
  return info.mode.toString(8).slice(-3);
};

const compareWithUpstream = async (root: string) => {
  assert.ok(process.env.RUNNER_TEMP !== undefined);
  const source = path.join(process.env.RUNNER_TEMP, "lean");
  const expected = await inventory(source);
  assert.deepEqual(await inventory(root), expected);
  await Array.fromAsync(expected, async (file) => {
    const relative = path.join("lib/lean", file);
    const installed = path.join(root, relative);
    assert.equal(await permissions(installed), "600", relative);
    const original = await readFile(path.join(source, relative));
    assert.ok(original.equals(await readFile(installed)), relative);
  });
  await Array.fromAsync(nativeFiles, async (file) => {
    const original = path.join(source, file);
    const installed = path.join(root, file);
    assert.equal(
      await permissions(installed),
      await permissions(original),
      file
    );
    execFileSync("cmp", [original, installed]);
  });
  console.log(
    `Compared ${expected.length} restored modules and ${nativeFiles.length} executables with the verified upstream release`
  );
};

assert.ok(hostPlatform);
if (process.env.PLATFORM !== undefined) {
  assert.equal(hostPlatform.platform, process.env.PLATFORM);
}
{
  await using runtime = await mkdtempDisposable(
    path.join(tmpdir(), "lean-runtime-consumer-")
  );
  const toolchain = await checkRuntime(runtime.path);
  if (manager === "npm" && runtimes.length > 0) {
    await compareWithUpstream(toolchain);
  }
  if (manager === "npm" && process.env.CHECK_SOURCE === "true") {
    const options = {
      env: { ...process.env, LEAN_SYSROOT: toolchain },
      stdio: "inherit"
    } as const;
    if (process.platform === "linux") {
      execFileSync(
        "bun",
        [
          "run",
          "--parallel",
          "check:markdownlint-cli2",
          "check:typecheck",
          "check:ultracite"
        ],
        options
      );
      execFileSync(process.execPath, ["scripts/check-linux-proof.ts"], options);
    } else {
      execFileSync("bun", ["run", "check"], options);
    }
  }
}
await checkClients();
await checkCli();
{
  await using combined = await mkdtempDisposable(
    path.join(tmpdir(), "lean-plugin-install-")
  );
  await install(combined.path, ["plugin"]);
  const bin = path.join(combined.path, "node_modules/.bin");
  const command = path.join(bin, "lean");
  const mcpCommand = path.join(bin, "lean-mcp");
  const cwd = path.join(combined.path, "Approved project α");
  await writeProof(cwd);
  const env = {
    HOME: path.join(combined.path, "home"),
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`
  };
  await mkdir(env.HOME);
  const prefix = execFileSync(command, ["--print-prefix"], {
    cwd,
    env,
    encoding: "utf-8",
    timeout: 300_000
  }).trim();
  checkNativeTools(bin, prefix, { cwd, env });
  const project = await realpath(cwd);
  for (const [name, ...args] of [
    ["lean-diagnostics", "Example.lean"],
    ["lean-verify"]
  ]) {
    const output = execFileSync(path.join(bin, name), args, {
      cwd,
      env,
      encoding: "utf-8",
      timeout: 420_000
    });
    assert.partialDeepStrictEqual(JSON.parse(output), {
      status: "passed",
      project
    });
  }
  await withInstalledClient(
    {
      name: "lean-plugin-consumer",
      transport: { command: mcpCommand, cwd, env }
    },
    async (client) => {
      assert.deepEqual(client.getServerVersion(), {
        name: metadata.name,
        version: metadata.version
      });
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(({ name }) => name).toSorted(), [
        "lean_diagnostics",
        "lean_open_verification",
        "lean_verify"
      ]);
      const result = await checkTool(client, "Example.lean");
      assert.equal(result.status, "passed", result.output);
      assert.equal(result.project, await realpath(cwd));
    }
  );
  await checkModernStdio({
    command: mcpCommand,
    args: [],
    cwd,
    env,
    server: metadata,
    project
  });
  if (manager === "npm") {
    assert.ok(
      execFileSync("npx", ["--offline", "lean-plugin", "--version"], {
        cwd: combined.path,
        env,
        encoding: "utf-8",
        timeout: 300_000
      }).includes(leanVersion)
    );
  }
}
await using directory = await mkdtempDisposable(
  path.join(tmpdir(), "lean-mcp-install-")
);
const root = directory.path;
const home = path.join(root, "empty home");
const project = path.join(root, "assets", "Proof α");
await install(root, ["mcp"]);
if (manager === "npm" && runtimes.length === 0) {
  assert.ok(process.env.RUNTIME_INTEGRITY !== undefined);
  await verifyInstalledRuntime(
    root,
    hostPlatform,
    process.env.RUNTIME_INTEGRITY
  );
}
await mkdir(home);
const proof = await writeProof(project);
const installed = path.join(root, "node_modules", metadata.name);
assert.partialDeepStrictEqual(
  JSON.parse(await readFile(path.join(installed, "package.json"), "utf-8")),
  {
    name: metadata.name,
    version: metadata.version,
    dependencies: runtimeDependencies
  }
);
const command = await realpath(path.join(installed, metadata.bin["lean-mcp"]));
await checkModernStdio({
  command: path.join(root, "node_modules/.bin/lean-mcp"),
  args: [],
  cwd: project,
  env: { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
  server: metadata,
  project: await realpath(project)
});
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
