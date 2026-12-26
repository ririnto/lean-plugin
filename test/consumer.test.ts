import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtempDisposable,
  realpath,
  readFile,
  rename,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

import { leanVersion } from "../packages/runtime/src/lean-version.ts";
import { finishAll, installPackage, runCommand } from "./support/install.ts";
import { checkTool, connectSpawnedClient } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { writeToolchain } from "./support/staging.ts";

const unavailableProject =
  "Choose an absolute, host-approved Lake project with a regular lakefile.lean or lakefile.toml. Supply project when the server has no usable default. Home, root and plugin directories cannot serve as defaults.";
const validProof = "theorem identity (n : Nat) : n = n := rfl\n";
const diagnostics = z.array(
  z.strictObject({
    file: z.string(),
    line: z.int().positive(),
    column: z.int().nonnegative(),
    endPos: z
      .strictObject({ line: z.int().positive(), column: z.int().nonnegative() })
      .optional(),
    severity: z.enum(["error", "warning", "information"]),
    message: z.string().min(1)
  })
);
const countVersionProbes = (trace: string) =>
  trace.split("[lean-plugin] lean version started").length - 1;

await test(
  "the installed executable serves MCP and verifies an approved package when provisioned",
  { concurrency: 2, timeout: 750_000 },
  async (context) => {
    await using installation = await mkdtempDisposable(
      path.join(tmpdir(), "lean-plugin-consumer-")
    );
    const consumer = installation.path;
    const executable = await installPackage(consumer);
    await finishAll(
      ["240.5", "239", "601"].map(async (value) => {
        await assert.rejects(
          runCommand(process.execPath, [executable], {
            env: { LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS: value },
            timeout: 5000
          }),
          {
            code: 1,
            stderr:
              /LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS must be a whole number of seconds from 240 to 600/u
          },
          `Setting ${value} must fail at startup`
        );
      })
    );

    if (process.platform !== "linux" && process.platform !== "darwin") {
      return;
    }
    const { LEAN_SYSROOT = "" } = process.env;
    const noSandbox = sandboxSkip();
    const proofSkip =
      LEAN_SYSROOT === ""
        ? "Lean checks require LEAN_SYSROOT."
        : process.platform === "linux" && noSandbox;
    const nativeDiagnostics =
      process.platform === "darwin" && LEAN_SYSROOT !== "";
    const home = await realpath(consumer);
    const project = path.join(consumer, "fixture");
    const outside = path.join(consumer, "Outside.lean");
    const homeAlias = path.join(consumer, "home-alias");
    const fixture = path.join(project, "Fixture.lean");
    const manifest = path.join(project, "lake-manifest.json");
    await mkdir(project);
    await finishAll(
      Object.entries({
        [fixture]: validProof,
        [outside]: validProof,
        [path.join(home, "Fixture.lean")]: validProof,
        [manifest]:
          '{"version":"1.2.0","packagesDir":".lake/packages","packages":[],"name":"Fixture","lakeDir":".lake"}\n',
        [path.join(project, "lean-toolchain")]:
          "leanprover/lean4:v4.38.0-rc2\n",
        [path.join(project, "lakefile.toml")]:
          'name = "Fixture"\ndefaultTargets = ["Fixture"]\n\n[[lean_lib]]\nname = "Fixture"\n'
      }).map(async ([file, contents]) => {
        await writeFile(file, contents);
      })
    );
    const escaped = path.join(project, "Escaped.lean");
    await finishAll([
      symlink(home, homeAlias, "dir"),
      symlink(outside, escaped)
    ]);

    const connect = async (
      cleanup: AsyncDisposableStack,
      {
        cwd,
        directory,
        pluginRoot,
        pluginData,
        allowSelection,
        toolchain,
        homeDirectory,
        onStderr
      }: {
        cwd?: string;
        directory?: string;
        pluginRoot?: string;
        pluginData?: string;
        allowSelection?: string;
        toolchain?: string;
        homeDirectory?: string;
        onStderr?: (chunk: Buffer) => void;
      }
    ) => {
      const { client } = await connectSpawnedClient(
        cleanup,
        spawn(executable, [], {
          cwd,
          env: {
            ...getDefaultEnvironment(),
            ...(homeDirectory === undefined ? {} : { HOME: homeDirectory }),
            NODE_USE_SYSTEM_CA: "1",
            PLUGIN_ROOT: pluginRoot,
            PLUGIN_DATA: pluginData,
            LEAN_PLUGIN_ALLOW_PROJECT_SELECTION: allowSelection,
            LEAN_PLUGIN_PROJECT: directory,
            LEAN_SYSROOT: toolchain,
            LEAN_PLUGIN_TRACE: onStderr === undefined ? "0" : "1"
          },
          stdio: ["pipe", "pipe", "pipe"]
        }),
        {
          name: "lean-plugin-consumer",
          waitFor: "exit-and-close",
          cleanExit: true,
          onStderr
        }
      );
      return client;
    };
    await using cleanup = new AsyncDisposableStack();
    let trace = "";
    const client = await connect(cleanup, {
      cwd: project,
      toolchain: LEAN_SYSROOT,
      onStderr(chunk) {
        trace += String(chunk);
      }
    });
    const { tools } = await client.listTools();
    const opener = tools.find(({ name }) => name === "lean_open_verification");
    const {
      ui: { resourceUri }
    } = z
      .object({
        ui: z.object({
          resourceUri: z.string()
        })
      })
      .parse(opener?._meta);
    const opened = await client.callTool({
      name: "lean_open_verification",
      arguments: {}
    });
    assert.equal(opened.isError ?? false, false);
    assert.ok(
      opened.content.some(
        (item) => item.type === "text" && item.text.trim() !== ""
      )
    );
    const { contents } = await client.readResource({ uri: resourceUri });
    assert.equal(contents.length, 1);
    const [resource] = contents;
    assert.equal(resource?.uri, resourceUri);
    assert.equal(resource.mimeType, "text/html;profile=mcp-app");
    assert.ok(
      "text" in resource &&
        typeof resource.text === "string" &&
        resource.text.trim() !== ""
    );
    const toolchain = path.join(consumer, "fixture-toolchain");
    await mkdir(path.join(toolchain, "bin"), { recursive: true });
    await finishAll(
      ["lean", "lake"].map(async (name) => {
        await writeFile(path.join(toolchain, "bin", name), "");
      })
    );
    await finishAll(
      [
        {
          directory: path.relative(process.cwd(), project),
          invalidFiles: ["../Fixture.lean"]
        },
        {
          directory: path.join(consumer, "missing-project"),
          output: unavailableProject
        },
        { directory: outside, toolchain, output: unavailableProject },
        {
          directory: project,
          invalidFiles: [
            "sub/../Fixture.lean",
            "Escaped.lean",
            outside,
            "Missing.lean"
          ]
        }
      ].map(
        async ({ directory, toolchain: input, output, invalidFiles = [] }) => {
          let projectTrace = "";
          {
            await using isolated = new AsyncDisposableStack();
            const connection = await connect(isolated, {
              directory,
              toolchain: input ?? "",
              onStderr(chunk) {
                projectTrace += String(chunk);
              }
            });
            await finishAll(
              invalidFiles.map(async (file) => {
                const result = await checkTool(connection, file);
                assert.equal(result.status, "invalid_input", file);
              })
            );
            const diagnostic = await checkTool(connection, "Fixture.lean");
            assert.equal(diagnostic.status, "unavailable", directory);
            if (output !== undefined) {
              assert.equal(diagnostic.output, output, directory);
            }
            if (directory === project) {
              const proof = await checkTool(connection);
              assert.equal(proof.status, "unavailable");
              const afterProof = await checkTool(connection, "Fixture.lean");
              assert.equal(
                afterProof.status,
                "unavailable",
                "Diagnostics after verification in the same unconfigured session"
              );
            }
          }
          assert.equal(projectTrace, "");
        }
      )
    );
    await rm(escaped);
    await context.test(
      "does not fall back to another project or run in the plugin root",
      async () => {
        const nested = path.join(project, "nested");
        await mkdir(nested);
        await writeFile(path.join(nested, "Fixture.lean"), validProof);
        await finishAll(
          [
            { cwd: nested },
            { cwd: project, directory: "" },
            { cwd: project, directory: "." },
            { cwd: project, pluginRoot: project },
            ...[project, home, nested].map((pluginData) => ({
              cwd: project,
              pluginRoot: toolchain,
              pluginData
            })),
            { cwd: project, homeDirectory: project },
            { cwd: "/" }
          ].map(async (settings) => {
            await using isolated = new AsyncDisposableStack();
            let log = "";
            const connection = await connect(isolated, {
              ...settings,
              toolchain: LEAN_SYSROOT || toolchain,
              onStderr(chunk) {
                log += String(chunk);
              }
            });
            const verify = await checkTool(connection);
            const diagnosticsResult = await checkTool(
              connection,
              "Fixture.lean"
            );
            assert.equal(verify.status, "unavailable");
            assert.equal(diagnosticsResult.status, "unavailable");
            assert.equal(verify.output, unavailableProject);
            assert.equal(diagnosticsResult.output, unavailableProject);
            assert.equal(log, "");
          })
        );
      }
    );

    const checkProject = async (
      settings: {
        directory: string;
        homeDirectory: string;
        toolchain?: string;
      },
      expected: {
        project?: string;
        status: "unavailable" | "passed";
        output: string;
      }
    ) => {
      await using connection = new AsyncDisposableStack();
      const projectClient = await connect(connection, settings);
      assert.deepEqual(
        await checkTool(projectClient, "../outside.lean", 10_000),
        {
          status: "invalid_input",
          output:
            "Choose an existing project-relative .lean file without symlink components."
        }
      );
      await finishAll(
        [undefined, "Fixture.lean"].map(async (file) => {
          assert.deepEqual(
            await checkTool(projectClient, file, 10_000),
            file !== undefined && expected.status === "passed"
              ? { ...expected, diagnostics: [], diagnosticsTruncated: false }
              : expected
          );
        })
      );
    };
    await finishAll(
      (
        [
          ["canonical HOME", home],
          ["symlinked HOME", homeAlias],
          ["HOME with a trailing separator", `${home}${path.sep}`]
        ] as const
      ).map(async ([name, homeDirectory]) => {
        await context.test(`rejects ${name} as the project`, async () => {
          await checkProject(
            { directory: home, homeDirectory },
            { status: "unavailable", output: unavailableProject }
          );
        });
      })
    );
    await context.test(
      "reports missing Lean configuration for a separate project",
      async () => {
        await checkProject(
          { directory: project, homeDirectory: homeAlias, toolchain: "" },
          {
            status: "unavailable",
            output:
              "Set LEAN_SYSROOT to the absolute path of the unpacked Lean toolchain."
          }
        );
      }
    );
    await context.test(
      "checks a separate approved project with a stub toolchain",
      { skip: noSandbox },
      async () => {
        const stub = await writeToolchain(
          path.join(consumer, "stub-toolchain"),
          "#!/bin/sh\ncase \"$*\" in\n  check|'lean /project/Fixture.lean -- --json') test -f /project/Fixture.lean && printf 'separate project checked\\n' ;;\n  *) exit 1 ;;\nesac\n"
        );
        await checkProject(
          { directory: project, homeDirectory: homeAlias, toolchain: stub },
          {
            project: await realpath(project),
            status: "passed",
            output: "separate project checked"
          }
        );
      }
    );

    await context.test(
      "uses only the pinned managed Lean release when no override is set",
      { skip: process.platform === "linux" && noSandbox },
      async () => {
        const homeDirectory = path.join(consumer, "managed home");
        const releases = path.join(homeDirectory, ".local/share/lean-plugin");
        const managed = path.join(
          releases,
          `lean-${leanVersion}-${process.platform}${process.arch === "arm64" ? "_aarch64" : ""}`
        );
        const lake = "#!/bin/sh\nprintf 'managed check\\n'\n";
        const diagnose = async (
          override?: string,
          pluginRoot?: string,
          pluginData?: string
        ) => {
          await using isolated = new AsyncDisposableStack();
          const session = await connect(isolated, {
            cwd: project,
            homeDirectory,
            pluginRoot,
            pluginData,
            toolchain: override
          });
          return await checkTool(session, "Fixture.lean", 10_000);
        };
        await writeToolchain(path.join(releases, "lean-4.37.0-linux"), lake);
        const missing = await diagnose();
        assert.equal(missing.status, "unavailable");
        assert.ok(missing.output.includes(leanVersion));
        await writeToolchain(
          managed,
          lake,
          "#!/bin/sh\nprintf 'Lean (version 4.37.0, stub)\\n'\n"
        );
        const incompatible = await diagnose();
        assert.equal(incompatible.status, "unavailable");
        assert.ok(incompatible.output.includes(leanVersion));
        await writeToolchain(managed, lake);
        const automatic = await diagnose();
        assert.equal(automatic.status, "passed", automatic.output);
        assert.equal(automatic.output, "managed check");
        const explicit = await diagnose(
          await writeToolchain(
            path.join(consumer, "explicit"),
            "#!/bin/sh\nprintf 'explicit check\\n'\n"
          )
        );
        assert.equal(explicit.status, "passed", explicit.output);
        assert.equal(explicit.output, "explicit check");
        await finishAll(
          ["", "relative", path.join(consumer, "absent"), project].map(
            async (override) => {
              const result = await diagnose(override);
              assert.equal(result.status, "unavailable", override);
            }
          )
        );
        const root = path.join(home, "plugin-root");
        const data = path.join(home, "plugin-data");
        await mkdir(root);
        const dataRelease = path.join(data, path.basename(managed));
        const dataLake = "#!/bin/sh\nprintf 'data check\\n'\n";
        await writeToolchain(dataRelease, dataLake);
        const fromData = await diagnose(undefined, root, data);
        assert.equal(fromData.status, "passed", fromData.output);
        assert.equal(fromData.output, "data check");
        const ambient = await diagnose(undefined, undefined, data);
        assert.equal(ambient.output, "managed check");
        const alias = path.join(home, "data-alias");
        await symlink(data, alias, "dir");
        await finishAll(
          ["", "relative", alias, path.join(home, "missing-data")].map(
            async (invalid) => {
              const result = await diagnose(undefined, root, invalid);
              assert.equal(result.status, "unavailable", invalid);
            }
          )
        );
        const explicitData = await diagnose(
          path.join(home, "explicit"),
          root,
          data
        );
        assert.equal(explicitData.output, "explicit check");
        const invalidOverride = await diagnose("relative", root, data);
        assert.equal(invalidOverride.status, "unavailable");
        await writeToolchain(
          dataRelease,
          dataLake,
          "#!/bin/sh\nprintf 'Lean (version 4.37.0, stub)\\n'\n"
        );
        const wrongVersion = await diagnose(undefined, root, data);
        assert.equal(wrongVersion.status, "unavailable");
        await rm(dataRelease, { recursive: true });
        const absent = await diagnose(undefined, root, data);
        assert.equal(absent.status, "unavailable");
        await symlink(await realpath(managed), dataRelease, "dir");
        const redirect = await diagnose(undefined, root, data);
        assert.equal(redirect.status, "unavailable");
        await rename(managed, path.join(releases, "other"));
        await symlink("other", managed, "dir");
        const linked = await diagnose();
        assert.equal(linked.status, "unavailable");
      }
    );
    const sorryProject = path.join(consumer, "rejected-proof");
    if (proofSkip === false) {
      await cp(project, sorryProject, { recursive: true });
      await mkdir(path.join(project, "Examples"));
      await writeFile(
        path.join(sorryProject, "Fixture.lean"),
        "theorem falseClaim : False := sorry\n"
      );
    }
    await context.test(
      "selects only approved projects per call without changing the default",
      async () => {
        const second = path.join(consumer, "second");
        await mkdir(second);
        await writeFile(
          path.join(second, "lakefile.lean"),
          "import Lake\nopen Lake DSL\npackage Second\n"
        );
        await writeFile(
          path.join(second, "Fixture.lean"),
          "example : False := sorry\n"
        );
        await using isolated = new AsyncDisposableStack();
        const plugin = await connect(isolated, {
          cwd: toolchain,
          pluginRoot: toolchain,
          allowSelection: "1",
          toolchain
        });
        const pinned = await connect(isolated, {
          cwd: second,
          directory: project,
          allowSelection: "1",
          toolchain
        });
        const confined = await connect(isolated, {
          cwd: project,
          directory: "",
          allowSelection: "1",
          toolchain
        });
        for (const tool of tools) {
          assert.partialDeepStrictEqual(tool.inputSchema, {
            properties: { project: { type: "string" } }
          });
        }
        await finishAll(
          [project, second].map(async (selected) => {
            const report = await plugin.callTool({
              name: "lean_open_verification",
              arguments: { project: selected }
            });
            assert.deepEqual(report.structuredContent, { project: selected });
          })
        );
        await finishAll(
          (
            [
              [client, second],
              [plugin, "."],
              [plugin, ""],
              [plugin, "/"],
              [plugin, consumer],
              [plugin, path.join(project, "nested")],
              [confined, second],
              [pinned, second]
            ] as const
          ).map(async ([server, target]) => {
            await finishAll(
              ["lean_diagnostics", "lean_verify", "lean_open_verification"].map(
                async (name) => {
                  const response = await server.callTool({
                    name,
                    arguments: {
                      project: target,
                      ...(name === "lean_diagnostics"
                        ? { file: "Fixture.lean" }
                        : {})
                    }
                  });
                  assert.equal(response.isError, true);
                }
              )
            );
          })
        );
        const missing = await checkTool(plugin);
        assert.equal(missing.status, "unavailable");
        if (noSandbox === false) {
          const session = await connect(isolated, {
            cwd: toolchain,
            pluginRoot: toolchain,
            allowSelection: "1",
            toolchain: await writeToolchain(
              path.join(consumer, "select-toolchain"),
              "#!/bin/sh\ncat /project/Fixture.lean\n"
            )
          });
          const requested = `${second}/.`;
          const selected = await session.callTool({
            name: "lean_verify",
            arguments: { project: requested }
          });
          const canonical = await realpath(second);
          assert.deepEqual(selected._meta?.["lean-mcp/project"], {
            requested,
            canonical
          });
          assert.deepEqual(selected.structuredContent, {
            project: canonical,
            status: "passed",
            output: "example : False := sorry"
          });
          const noDefault = await checkTool(session);
          assert.equal(noDefault.status, "unavailable");
        }
        await rename(second, path.join(consumer, "moved"));
        await symlink(project, second, "dir");
        const replaced = await plugin.callTool({
          name: "lean_verify",
          arguments: { project: second }
        });
        assert.partialDeepStrictEqual(replaced.structuredContent, {
          status: "invalid_input"
        });
      }
    );
    await context.test(
      "interleaves same-name files across approved roots and keeps the startup default",
      { skip: proofSkip },
      async () => {
        await using isolated = new AsyncDisposableStack();
        const session = await connect(isolated, {
          cwd: project,
          allowSelection: "1",
          toolchain: LEAN_SYSROOT
        });
        const diagnose = async (selected?: string) =>
          await session.callTool(
            {
              name: "lean_diagnostics",
              arguments: { file: "Fixture.lean", project: selected }
            },
            { timeout: 180_000 }
          );
        const [first, other, denied] = await Promise.all([
          diagnose(project),
          diagnose(sorryProject),
          diagnose(consumer)
        ]);
        const canonical = await realpath(project);
        assert.partialDeepStrictEqual(first.structuredContent, {
          project: canonical,
          status: "passed",
          diagnostics: []
        });
        assert.partialDeepStrictEqual(other.structuredContent, {
          project: await realpath(sorryProject),
          status: "passed"
        });
        assert.match(
          JSON.stringify(
            z.object({ diagnostics }).parse(other.structuredContent).diagnostics
          ),
          /sorry/u
        );
        assert.partialDeepStrictEqual(denied.structuredContent, {
          status: "invalid_input"
        });
        const again = await diagnose();
        assert.deepEqual(again.structuredContent, first.structuredContent);
      }
    );
    const invalid = await checkTool(client, "../outside.lean");
    assert.equal(invalid.status, "invalid_input");
    await context.test(
      "elaborates a valid Lean file",
      { skip: proofSkip },
      async () => {
        const result = await checkTool(client, "Fixture.lean");
        assert.equal(result.status, "passed", result.output);
        assert.deepEqual(result.diagnostics, []);
        assert.equal(result.diagnosticsTruncated, false);
      }
    );
    await context.test(
      "locates Lean messages by Unicode scalar column in a nested file",
      { skip: proofSkip },
      async () => {
        const file = "Examples/例.lean";
        await writeFile(
          path.join(project, file),
          'example : True := by sorry\n#check Nat\ndef broken : Nat := ("😀", missingName).2\ndef another : Nat := "abc"\n'
        );
        const result = await checkTool(client, file);
        assert.equal(result.status, "failed", result.output);
        assert.equal(result.diagnosticsTruncated, false);
        const entries = diagnostics.parse(result.diagnostics);
        assert.deepEqual(
          entries.map(({ file: source, line, column, severity }) => [
            source,
            line,
            column,
            severity
          ]),
          [
            [file, 1, 0, "warning"],
            [file, 2, 0, "information"],
            [file, 3, 26, "error"],
            [file, 4, 21, "error"]
          ]
        );
        assert.match(entries[0].message, /sorry/u);
        assert.match(entries[1].message, /Nat/u);
        assert.match(entries[2].message, /missingName/u);
        assert.deepEqual(entries[2].endPos, { line: 3, column: 37 });
        assert.match(entries[3].message, /type mismatch/iu);
      }
    );
    await context.test(
      "reports when successful elaboration exceeds the diagnostic limit",
      { skip: proofSkip },
      async () => {
        const file = "Examples/Many.lean";
        await writeFile(path.join(project, file), "#check Nat\n".repeat(65));
        const result = await checkTool(client, file);
        assert.equal(result.status, "passed", result.output);
        assert.equal(result.diagnosticsTruncated, true);
        const entries = diagnostics.parse(result.diagnostics);
        assert.deepEqual(
          entries.map(({ line }) => line),
          Array.from({ length: 64 }, (_, index) => index + 1)
        );
      }
    );
    await context.test(
      "native diagnostics report Lean errors and confine project IO",
      {
        skip:
          !nativeDiagnostics && "Requires the official macOS Lean toolchain."
      },
      async () => {
        await writeFile(
          path.join(project, "Examples/Rejected.lean"),
          `def rejected : Nat := "not a number"\n#eval IO.FS.readFile ${JSON.stringify(outside)}\n#eval IO.FS.writeFile ${JSON.stringify(outside)} "changed"\n`
        );
        const rejected = await checkTool(client, "Examples/Rejected.lean");
        assert.equal(rejected.status, "failed", rejected.output);
        assert.match(rejected.output, /type mismatch/iu);
        for (const line of [2, 3]) {
          assert.ok(
            rejected.output
              .split("\n")
              .some(
                (message) =>
                  message.includes(`Rejected.lean:${line}:`) &&
                  /permission denied|operation not permitted/iu.test(message)
              ),
            rejected.output
          );
        }
        assert.equal(await readFile(outside, "utf-8"), validProof);
      }
    );
    if (proofSkip === false) {
      await rm(path.join(project, "Examples"), { recursive: true });
    }
    await finishAll([
      context.test("accepts a valid proof", { skip: proofSkip }, async () => {
        const result = await checkTool(client);
        assert.equal(result.status, "passed", result.output);
        assert.match(result.output, /Lean default kernel accepts/u);
        assert.equal("diagnostics" in result, false);
        assert.equal("diagnosticsTruncated" in result, false);
      }),
      context.test(
        "rejects a proof with sorry",
        { skip: proofSkip },
        async () => {
          let sorryTrace = "";
          {
            await using isolated = new AsyncDisposableStack();
            const sorryClient = await connect(isolated, {
              cwd: sorryProject,
              toolchain: LEAN_SYSROOT,
              onStderr(chunk) {
                sorryTrace += String(chunk);
              }
            });
            const result = await checkTool(sorryClient);
            assert.equal(result.status, "failed", result.output);
            assert.match(result.output, /sorryAx|sorry/u);
            assert.equal("diagnostics" in result, false);
            assert.equal("diagnosticsTruncated" in result, false);
          }
          assert.equal(countVersionProbes(sorryTrace), 1);
        }
      )
    ]);
    await context.test(
      "declines a linked macOS Lake build directory",
      {
        skip:
          !nativeDiagnostics && "Requires the official macOS Lean toolchain."
      },
      async () => {
        const linked = path.join(project, ".lake");
        await symlink(home, linked, "dir");
        try {
          const result = await checkTool(client);
          assert.equal(result.status, "unavailable", result.output);
          assert.match(result.output, /ordinary \.lake directory/u);
        } finally {
          await rm(linked);
        }
      }
    );
    await context.test(
      "reports a missing Lake manifest after the Lean probe",
      { skip: proofSkip },
      async () => {
        await rm(manifest);
        const result = await checkTool(client);
        assert.equal(result.status, "unavailable", result.output);
        assert.match(result.output, /lake-manifest\.json/u);
      }
    );
    await cleanup.disposeAsync();
    assert.equal(
      countVersionProbes(trace),
      proofSkip === false ? 5 + 2 * Number(nativeDiagnostics) : 0
    );
  }
);
