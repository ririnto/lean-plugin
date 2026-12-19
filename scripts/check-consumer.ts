import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  mkdtempDisposable,
  readFile,
  realpath,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { z } from "zod/v4";

import cli from "../apps/cli/package.json" with { type: "json" };
import mcp from "../apps/mcp/package.json" with { type: "json" };
import plugin from "../package.json" with { type: "json" };
import {
  commonPackages,
  hostPlatform,
  leanPlatforms,
  leanVersion,
  runtimeAlias,
  runtimePackage,
  runtimeParts,
  runtimeVersion
} from "../src/lean-version.ts";
import { withInstalledClient } from "../test/support/mcp.ts";

export const [manager, mcpArchive, cliArchive, pluginArchive, ...runtimes] =
  process.argv.slice(2);
assert.ok(manager === "npm" || manager === "pnpm");
assert.ok(
  mcpArchive !== undefined &&
    cliArchive !== undefined &&
    pluginArchive !== undefined
);
assert.ok(hostPlatform);
const files = Object.fromEntries(
  runtimes.map((file) => [
    `@lean-plugin/${path.basename(file, ".tgz")}`,
    `file:${path.resolve(file)}`
  ])
);
if (runtimes.length > 0) {
  assert.deepEqual(
    Object.keys(files).toSorted(),
    [...commonPackages, hostPlatform].map(({ name }) => name).toSorted()
  );
}
const overrides = { ...files };
const runtimeFile = files[runtimePackage.name];
if (runtimeFile !== undefined) {
  overrides[runtimeAlias] = runtimeFile;
}
const clients = {
  plugin: {
    name: plugin.name,
    version: plugin.version,
    spec: `file:${path.resolve(pluginArchive)}`
  },
  mcp: {
    name: mcp.name,
    version: mcp.version,
    spec: `file:${path.resolve(mcpArchive)}`
  },
  cli: {
    name: cli.name,
    version: cli.version,
    spec: `file:${path.resolve(cliArchive)}`
  },
  runtime: {
    name: runtimePackage.name,
    version: runtimeVersion,
    spec: files[runtimePackage.name] ?? runtimeVersion
  }
};

const [cliBin] = Object.keys(cli.bin);
const [pluginBin] = Object.keys(plugin.bin);
assert.ok(cliBin !== undefined && pluginBin !== undefined);

export const install = async (
  root: string,
  packages: readonly (keyof typeof clients)[],
  strategy?: "nested"
) => {
  const devDependencies = Object.fromEntries(
    packages.map((key) => [clients[key].name, clients[key].spec])
  );
  const testOverrides = { ...overrides };
  if (packages.includes("plugin")) {
    testOverrides[cli.name] = clients.cli.spec;
    testOverrides[mcp.name] = clients.mcp.spec;
  }
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      devDependencies,
      ...(manager === "npm" && { overrides: testOverrides })
    })
  );
  if (manager === "pnpm" && Object.keys(testOverrides).length > 0) {
    await writeFile(
      path.join(root, "pnpm-workspace.yaml"),
      [
        "overrides:",
        ...Object.entries(testOverrides).map(
          ([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`
        ),
        ""
      ].join("\n")
    );
  }
  const options = {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      npm_config_audit: "false",
      npm_config_fund: "false",
      ...(strategy === "nested" && { npm_config_install_strategy: strategy })
    }
  } as const;
  execFileSync(manager, ["install", "--ignore-scripts"], options);
  const lock = path.join(
    root,
    manager === "npm" ? "package-lock.json" : "pnpm-lock.yaml"
  );
  const online = await readFile(lock);
  await rm(path.join(root, "node_modules"), { recursive: true });
  execFileSync(
    manager,
    [
      manager === "npm" && runtimes.length === 0 ? "ci" : "install",
      ...(manager === "pnpm" ? ["--frozen-lockfile"] : []),
      "--offline",
      "--ignore-scripts"
    ],
    options
  );
  assert.ok(
    online.equals(await readFile(lock)),
    "Offline reinstall changed the lockfile"
  );
  const manifestPaths = await Promise.all(
    packages.map(async (key) => {
      const file = await realpath(
        path.join(root, "node_modules", clients[key].name, "package.json")
      );
      assert.partialDeepStrictEqual(JSON.parse(await readFile(file, "utf-8")), {
        name: clients[key].name,
        version: clients[key].version
      });
      if (key === "runtime") {
        return [file];
      }
      const scope = key === "plugin" ? [clients.cli, clients.mcp] : [];
      const runtimeConsumers = await Promise.all(
        scope.map(async ({ name, version }) => {
          const dependency = findPackageJSON(name, file);
          assert.ok(dependency !== undefined, name);
          assert.partialDeepStrictEqual(
            JSON.parse(await readFile(dependency, "utf-8")),
            { name, version }
          );
          return dependency;
        })
      );
      return await Array.fromAsync(
        key === "plugin" ? runtimeConsumers : [file],
        async (consumer) => {
          const pkg = findPackageJSON(runtimeAlias, consumer);
          assert.ok(pkg !== undefined, consumer);
          return await realpath(pkg);
        }
      );
    })
  );
  const roots = new Set(manifestPaths.flat());
  if (strategy !== "nested") {
    assert.equal(roots.size, 1, "Consumers installed different runtimes");
  }
  assert.ok(roots.size > 0);
  if (!packages.includes("runtime")) {
    assert.throws(
      () =>
        findPackageJSON(runtimePackage.name, path.join(root, "package.json")),
      { code: "ERR_MODULE_NOT_FOUND" }
    );
  }
  await Promise.all(
    [...roots].map(async (runtime) => {
      assert.partialDeepStrictEqual(
        JSON.parse(await readFile(runtime, "utf-8")),
        {
          name: runtimePackage.name,
          version: runtimeVersion
        }
      );
      await Promise.all(
        runtimeParts.map(async ({ name }) => {
          const manifest = findPackageJSON(name, runtime);
          assert.ok(manifest !== undefined);
          assert.partialDeepStrictEqual(
            JSON.parse(await readFile(manifest, "utf-8")),
            {
              name,
              version: runtimeVersion
            }
          );
        })
      );
      for (const platform of leanPlatforms) {
        if (platform === hostPlatform) {
          assert.ok(findPackageJSON(platform.name, runtime) !== undefined);
        } else {
          assert.throws(() => findPackageJSON(platform.name, runtime), {
            code: "ERR_MODULE_NOT_FOUND"
          });
        }
      }
    })
  );
  console.log(
    `${manager} reinstalled ${packages.join(", ")} offline with ${strategy === "nested" ? "the nested npm layout" : "one runtime"}`
  );
};

export const writeProof = async (project: string) => {
  await mkdir(project, { recursive: true });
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
  const proof = path.join(project, "Proof.lean");
  await writeFile(proof, "theorem one_add_one : 1 + 1 = 2 := rfl\n");
  return proof;
};

const checkMixedBin = async (root: string, command: string) => {
  await withInstalledClient(
    {
      name: "lean-mixed-consumer",
      transport: { command, args: ["mcp"], cwd: root }
    },
    async (client) => {
      assert.deepEqual(client.getServerVersion(), {
        name: mcp.name,
        version: mcp.version
      });
      const { tools } = await client.listTools();
      assert.ok(tools.some(({ name }) => name === "lean_diagnostics"));
    }
  );
};

export const checkClients = async () => {
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-clients-")
  );
  const root = directory.path;
  await install(root, ["plugin", "mcp", "cli"]);
  await Promise.all(
    ["lean-mcp", pluginBin].map(async (bin) => {
      await access(path.join(root, "node_modules", ".bin", bin));
    })
  );
  assert.match(
    execFileSync(
      path.join(root, "node_modules/.bin", cliBin),
      ["verify", "--help"],
      { encoding: "utf-8" }
    ),
    /verify/u
  );
  await checkMixedBin(root, path.join(root, "node_modules/.bin", pluginBin));
  if (manager === "npm") {
    await using nested = await mkdtempDisposable(
      path.join(tmpdir(), "lean-nested-clients-")
    );
    await install(nested.path, ["plugin", "cli"], "nested");
    const cliEntry = path.join(
      nested.path,
      "node_modules",
      cli.name,
      cli.bin.lean
    );
    assert.throws(() => findPackageJSON(mcp.name, cliEntry), {
      code: "ERR_MODULE_NOT_FOUND"
    });
    await checkMixedBin(
      nested.path,
      path.join(nested.path, "node_modules/.bin", pluginBin)
    );
    await checkMixedBin(nested.path, cliEntry);
  }
};

export const checkCli = async () => {
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-cli-")
  );
  const root = directory.path;
  await install(root, ["cli"]);
  const home = path.join(root, "empty home");
  await mkdir(home);
  const project = path.join(root, "proof α");
  const proof = await writeProof(project);
  const command = path.join(root, "node_modules/.bin", cliBin);
  assert.throws(
    () =>
      findPackageJSON(
        "@modelcontextprotocol/server",
        path.join(root, "node_modules/@lean-plugin/cli/dist/cli.js")
      ),
    { code: "ERR_MODULE_NOT_FOUND" }
  );
  const unavailable = spawnSync(command, ["mcp"], { encoding: "utf-8" });
  assert.equal(unavailable.status, 2);
  assert.equal(unavailable.stdout, "");
  assert.match(unavailable.stderr, /Install @lean-plugin\/mcp/u);
  const run = (args: string[], expected: number) => {
    const result = spawnSync(command, args, {
      cwd: root,
      env: {
        HOME: home,
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`
      },
      encoding: "utf-8",
      timeout: 420_000
    });
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return z
      .object({ status: z.string(), output: z.string() })
      .parse(JSON.parse(result.stdout));
  };
  const args = ["verify", "--project", project];
  const accepted = run(args, 0);
  assert.match(accepted.output, /Lean default kernel accepts/u);
  await writeFile(proof, "theorem broken : 1 + 1 = 3 := rfl\n");
  const rejected = run(["diagnostics", "Proof.lean", "--project", project], 1);
  assert.equal(rejected.status, "failed");
  assert.equal(
    run(["verify", "--project", "relative"], 2).status,
    "invalid_input"
  );
  const native = (cwd: string, ...argv: string[]) =>
    execFileSync(command, argv, {
      cwd,
      env: {
        HOME: home,
        PATH: `${path.dirname(process.execPath)}:${root}/node_modules/.bin:/usr/bin:/bin`,
        LEAN: command,
        LEAN_SYSROOT: root,
        LAKE: command,
        LEAN_PLUGIN_PROJECT: project,
        LEAN_PATH: root
      },
      encoding: "utf-8",
      timeout: 300_000
    }).trim();
  assert.ok(native(root, "--version").includes(leanVersion));
  assert.ok(native(root, "lake", "--version").includes(leanVersion));
  assert.match(native(root, path.join(project, "Example.lean")), /3/u);
  assert.equal(
    native(
      root,
      "lake",
      "--dir",
      project,
      "env",
      "printenv",
      "LEAN_PLUGIN_PROJECT"
    ),
    project
  );
  const prefix = native(root, "--print-prefix");
  assert.equal(
    native(root, "lake", "--dir", project, "env", "lean", "--print-prefix"),
    prefix
  );
  await writeFile(proof, "theorem one_add_one : 1 + 1 = 2 := rfl\n");
  native(project, "lake", "check");
};

export const checkRuntime = async (root: string) => {
  await install(root, ["runtime"]);
  const home = path.join(root, "empty home");
  await mkdir(home);
  const project = path.join(root, "Proof α");
  await writeProof(project);
  const env = {
    HOME: home,
    XDG_CACHE_HOME: path.join(home, "cache"),
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`
  };
  const command = (bin: string, ...args: string[]) =>
    execFileSync(path.join(root, "node_modules/.bin", bin), args, {
      cwd: project,
      env,
      encoding: "utf-8",
      timeout: 300_000
    }).trim();
  const check = path.join(root, "check-runtime-api.ts");
  await cp(new URL("check-runtime-api.ts", import.meta.url), check);
  const prefix = execFileSync(process.execPath, [check], {
    cwd: project,
    env: { ...env, PATH: "" },
    encoding: "utf-8",
    timeout: 300_000
  }).trim();
  assert.equal(await realpath(prefix), prefix);
  const original = await stat(prefix);
  assert.ok(command("lean", "--version").includes(leanVersion));
  assert.ok(command("lake", "--version").includes(leanVersion));
  assert.equal(command("lean", "--print-prefix"), prefix);
  const current = await stat(prefix);
  assert.equal(current.ino, original.ino);
  assert.match(command("lean", "Example.lean"), /3/u);
  command("lake", "build");
  console.log(
    `${manager} verified the standalone Lean and Lake commands and stable prefix`
  );
  return prefix;
};
