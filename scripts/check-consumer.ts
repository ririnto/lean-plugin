import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtempDisposable,
  open,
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
} from "../packages/runtime/src/lean-version.ts";
import { eligibleRequest } from "../packages/verification/src/workspace.ts";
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
  const parts = ["lib", ".", "..", "..."];
  const requests = [
    "Main.lean",
    "/Main.lean",
    ...parts.flatMap((a) => parts.map((b) => `${a}/${b}/Main.lean`))
  ];
  await writeFile(
    path.join(project, "accepted.txt"),
    requests.filter(eligibleRequest).join("\n")
  );
  await cp(new URL("../examples/Paths.lean", import.meta.url), proof);
  return proof;
};

const checkMcpBin = async (root: string, command: string) => {
  await withInstalledClient(
    {
      name: "lean-mixed-consumer",
      transport: { command, cwd: root }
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
  const bin = path.join(root, "node_modules/.bin");
  assert.match(
    execFileSync(path.join(bin, "lean-verify"), ["--help"], {
      encoding: "utf-8"
    }),
    /^lean-verify /u
  );
  await checkMcpBin(root, path.join(bin, "lean-mcp"));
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
    await checkMcpBin(
      nested.path,
      path.join(
        nested.path,
        "node_modules",
        plugin.name,
        plugin.bin["lean-mcp"]
      )
    );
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
  const bin = path.join(root, "node_modules/.bin");
  assert.throws(
    () =>
      findPackageJSON(
        "@modelcontextprotocol/server",
        path.join(root, "node_modules", cli.name, cli.bin.lean)
      ),
    { code: "ERR_MODULE_NOT_FOUND" }
  );
  const run = (
    name: "lean-verify" | "lean-diagnostics",
    args: string[],
    expected: number,
    timeoutSeconds?: string
  ) => {
    const result = spawnSync(path.join(bin, name), args, {
      cwd: root,
      env: {
        HOME: home,
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS: timeoutSeconds
      },
      encoding: "utf-8",
      timeout: 420_000
    });
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return z
      .looseObject({ status: z.string(), output: z.string() })
      .parse(JSON.parse(result.stdout));
  };
  const unknownOption = run("lean-verify", ["--projet"], 2);
  assert.equal(unknownOption.status, "invalid_input");
  assert.ok(unknownOption.output.includes("--projet"));
  const missingFile = run("lean-diagnostics", [], 2);
  assert.equal(missingFile.status, "invalid_input");
  assert.match(missingFile.output, /<relative \.lean file>/u);
  const invalidTimeout = "239";
  assert.equal(
    run("lean-verify", ["--project", project], 2, invalidTimeout).status,
    "invalid_input"
  );
  assert.equal(
    run(
      "lean-diagnostics",
      ["Example.lean", "--project", project],
      2,
      invalidTimeout
    ).status,
    "invalid_input"
  );
  const env = {
    HOME: home,
    PATH: `${path.dirname(process.execPath)}:${bin}:/usr/bin:/bin`,
    LEAN: path.join(bin, "lean"),
    LEAN_SYSROOT: root,
    LAKE: path.join(bin, "lake"),
    LEAN_PLUGIN_PROJECT: project,
    LEAN_PATH: root
  };
  const native = (
    cwd: string,
    executable: "lean" | "lake",
    ...args: string[]
  ) =>
    execFileSync(path.join(bin, executable), args, {
      cwd,
      env,
      encoding: "utf-8",
      timeout: 300_000
    }).trim();
  native(project, "lake", "build");
  await writeFile(
    path.join(project, "Imported.lean"),
    'import Proof\nexample : accepted.head? = some "Main.lean".toList := by decide\n'
  );
  native(project, "lake", "lean", "Imported.lean");
  const accepted = run("lean-verify", ["--project", project], 0, "240");
  assert.match(accepted.output, /Lean default kernel accepts/u);
  const witness = path.join(project, "accepted.txt");
  const paths = await readFile(witness, "utf-8");
  await writeFile(witness, `../${paths}`);
  const imported = run(
    "lean-diagnostics",
    ["Imported.lean", "--project", project],
    1
  );
  assert.equal(imported.status, "failed");
  assert.equal(run("lean-verify", ["--project", project], 1).status, "failed");
  const rejected = run(
    "lean-diagnostics",
    ["Proof.lean", "--project", project],
    1
  );
  assert.equal(rejected.status, "failed");
  await writeFile(
    path.join(project, "Range.lean"),
    '/- 😀 -/ def α : Nat := ("wrong",\n  "still wrong")\n'
  );
  const ranged = run(
    "lean-diagnostics",
    ["Range.lean", "--project", project],
    1
  );
  assert.equal(ranged.status, "failed");
  assert.partialDeepStrictEqual(ranged.diagnostics, [
    {
      file: "Range.lean",
      severity: "error",
      line: 1,
      column: 23,
      endPos: { line: 2, column: 16 }
    }
  ]);
  assert.equal(
    run("lean-verify", ["--project", "relative"], 2).status,
    "invalid_input"
  );
  assert.match(native(root, "lean", path.join(project, "Example.lean")), /3/u);
  assert.match(native(project, "lake", "env", "lean", "Example.lean"), /3/u);
  assert.match(
    native(
      root,
      "lake",
      "--dir",
      project,
      "env",
      "lean",
      path.join(project, "Example.lean")
    ),
    /3/u
  );
  const invalidNative = spawnSync(
    path.join(bin, "lake"),
    ["env", "lean", proof],
    { cwd: project, env, encoding: "utf-8", timeout: 300_000 }
  );
  assert.ifError(invalidNative.error);
  assert.equal(invalidNative.status, 1, invalidNative.stderr);
  assert.match(`${invalidNative.stdout}\n${invalidNative.stderr}`, /error:/u);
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
  const prefix = native(root, "lean", "--print-prefix");
  checkNativeTools(bin, prefix, { cwd: root, env });
  assert.equal(
    native(root, "lake", "--dir", project, "env", "lean", "--print-prefix"),
    prefix
  );
  await writeFile(proof, "theorem one_add_one : 1 + 1 = 2 := rfl\n");
  native(project, "lake", "check");
  native(project, "lake", "build");
  await writeFile(
    path.join(project, "Workspace.lean"),
    "import Proof\n#check one_add_one\n"
  );
  assert.match(
    native(project, "lake", "env", "lean", "Workspace.lean"),
    /one_add_one/u
  );
  assert.match(
    native(
      root,
      "lake",
      "--dir",
      project,
      "env",
      "lean",
      path.join(project, "Workspace.lean")
    ),
    /one_add_one/u
  );
  const exported = path.join(root, "proof.jsonl");
  {
    await using output = await open(exported, "w");
    execFileSync(
      path.join(bin, "lake"),
      ["env", "leanexport", "Proof", "--", "one_add_one"],
      {
        cwd: project,
        env,
        stdio: ["ignore", output.fd, "pipe"],
        timeout: 300_000
      }
    );
  }
  assert.match(
    execFileSync(path.join(bin, "leanchecker"), ["--from-export", exported], {
      cwd: project,
      env,
      encoding: "utf-8",
      timeout: 300_000
    }),
    /Lean default kernel accepts/u
  );
};

export const checkNativeTools = (
  bin: string,
  prefix: string,
  { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }
) => {
  const options = { cwd, env, encoding: "utf-8", timeout: 300_000 } as const;
  const bundled = path.join(prefix, "bin");
  const nativeEnv = {
    HOME: env.HOME,
    PATH: `${bundled}:/usr/bin:/bin`,
    LEAN_SYSROOT: prefix,
    LAKE_NO_CACHE: "1"
  };
  for (const [tool, args, status] of [
    ["lean", ["--version"], 0],
    ["lake", ["--version"], 0],
    ["leanchecker", [], 1]
  ] as const) {
    const direct = spawnSync(path.join(bundled, tool), args, {
      ...options,
      env: nativeEnv
    });
    const wrapped = spawnSync(path.join(bin, tool), args, options);
    assert.ifError(direct.error);
    assert.ifError(wrapped.error);
    assert.equal(direct.status, status, direct.stderr);
    assert.equal(wrapped.status, direct.status, wrapped.stderr);
    assert.equal(wrapped.stdout, direct.stdout);
    assert.equal(wrapped.stderr, direct.stderr);
  }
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
