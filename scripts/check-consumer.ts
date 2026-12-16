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

import metadata from "../apps/mcp/package.json" with { type: "json" };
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

export const [manager, mcpArchive, cliArchive, pluginArchive, ...runtimes] =
  process.argv.slice(2);
assert.ok(manager === "npm" || manager === "pnpm");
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
if (files[runtimePackage.name] !== undefined) {
  overrides[runtimeAlias] = files[runtimePackage.name];
}
const clients = {
  plugin: { name: "lean-plugin", spec: `file:${path.resolve(pluginArchive)}` },
  mcp: { name: metadata.name, spec: `file:${path.resolve(mcpArchive)}` },
  cli: { name: "@lean-plugin/cli", spec: `file:${path.resolve(cliArchive)}` },
  runtime: {
    name: runtimePackage.name,
    spec: files[runtimePackage.name] ?? runtimeVersion
  }
};

export const install = async (
  root: string,
  packages: readonly (keyof typeof clients)[]
) => {
  const devDependencies = Object.fromEntries(
    packages.map((key) => [clients[key].name, clients[key].spec])
  );
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      private: true,
      devDependencies,
      ...(manager === "npm" && { overrides })
    })
  );
  if (manager === "pnpm" && runtimes.length > 0) {
    await writeFile(
      path.join(root, "pnpm-workspace.yaml"),
      [
        "overrides:",
        ...Object.entries(overrides).map(
          ([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`
        ),
        ""
      ].join("\n")
    );
  }
  const options = {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" }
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
  const roots = await Promise.all(
    packages.map(async (key) => {
      const manifest = await realpath(
        path.join(root, "node_modules", clients[key].name, "package.json")
      );
      const pkg =
        key === "runtime" ? manifest : findPackageJSON(runtimeAlias, manifest);
      assert.ok(pkg !== undefined);
      return await realpath(pkg);
    })
  );
  assert.equal(
    new Set(roots).size,
    1,
    "Consumers installed different runtimes"
  );
  assert.partialDeepStrictEqual(JSON.parse(await readFile(roots[0], "utf-8")), {
    name: runtimePackage.name,
    version: runtimeVersion
  });
  if (!packages.includes("runtime")) {
    assert.throws(
      () =>
        findPackageJSON(runtimePackage.name, path.join(root, "package.json")),
      { code: "ERR_MODULE_NOT_FOUND" }
    );
  }
  await Promise.all(
    runtimeParts.map(async ({ name }) => {
      const manifest = findPackageJSON(name, roots[0]);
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
      assert.ok(findPackageJSON(platform.name, roots[0]) !== undefined);
    } else {
      assert.throws(() => findPackageJSON(platform.name, roots[0]), {
        code: "ERR_MODULE_NOT_FOUND"
      });
    }
  }
  console.log(
    `${manager} reinstalled ${packages.join(", ")} offline with one runtime`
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

export const checkClients = async () => {
  await using directory = await mkdtempDisposable(
    path.join(tmpdir(), "lean-clients-")
  );
  const root = directory.path;
  await install(root, ["mcp", "cli"]);
  await Promise.all(
    ["lean-mcp", "lean"].map(async (bin) => {
      await access(path.join(root, "node_modules", ".bin", bin));
    })
  );
  assert.match(
    execFileSync(
      path.join(root, "node_modules/.bin/lean"),
      ["verify", "--help"],
      { encoding: "utf-8" }
    ),
    /lean verify/u
  );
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
  const command = path.join(root, "node_modules/.bin/lean");
  assert.throws(
    () =>
      findPackageJSON(
        "@modelcontextprotocol/server",
        path.join(root, "node_modules/@lean-plugin/cli/dist/cli.js")
      ),
    { code: "ERR_MODULE_NOT_FOUND" }
  );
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
  const native = (...argv: string[]) =>
    execFileSync(command, argv, {
      cwd: root,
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
  assert.ok(native("--version").includes(leanVersion));
  assert.ok(native("lake", "--version").includes(leanVersion));
  assert.match(native(path.join(project, "Example.lean")), /3/u);
  assert.equal(
    native("lake", "--dir", project, "env", "printenv", "LEAN_PLUGIN_PROJECT"),
    project
  );
  const prefix = native("--print-prefix");
  assert.equal(
    native("lake", "--dir", project, "env", "lean", "--print-prefix"),
    prefix
  );
  await writeFile(proof, "theorem one_add_one : 1 + 1 = 2 := rfl\n");
  native("lake", "--dir", project, "check");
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
  const check = path.join(root, "check-runtime-api.mts");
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
