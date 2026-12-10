import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  realpath,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

import { installPackage } from "./support/install.ts";
import { checkTool, connectSpawnedClient } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";

const unconfigured =
  process.platform === "darwin"
    ? "Configure absolute paths to an approved Lake workspace and an unpacked macOS Lean toolchain."
    : "Configure absolute project and toolchain paths on Linux with Bubblewrap.";
const homeRejected =
  "Choose a separate project directory instead of the home directory.";
const validProof = "theorem identity (n : Nat) : n = n := rfl\n";

await test(
  "the installed executable serves MCP and verifies an approved package when provisioned",
  { timeout: 750_000 },
  async (context) => {
    const consumer = await mkdtemp(
      path.join(tmpdir(), "lean-plugin-consumer-")
    );
    context.after(async () => {
      await rm(consumer, { recursive: true, force: true });
    });
    const executable = await installPackage(consumer);
    for (const value of ["240.5", "239", "601"]) {
      const invalid = spawnSync(process.execPath, [executable], {
        encoding: "utf-8",
        env: { LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS: value },
        timeout: 5000
      });
      assert.equal(invalid.status, 1, `Setting ${value} must fail at startup`);
      assert.match(
        invalid.stderr,
        /LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS must be a whole number of seconds from 240 to 600/u
      );
    }

    if (process.platform !== "linux" && process.platform !== "darwin") {
      return;
    }
    const { LEAN_PLUGIN_TOOLCHAIN = "" } = process.env;
    const noSandbox = sandboxSkip();
    const proofSkip =
      LEAN_PLUGIN_TOOLCHAIN === ""
        ? "Lean checks require LEAN_PLUGIN_TOOLCHAIN."
        : process.platform === "linux" && noSandbox;
    const nativeDiagnostics =
      process.platform === "darwin" && LEAN_PLUGIN_TOOLCHAIN !== "";
    const home = await realpath(consumer);
    const project = path.join(consumer, "fixture");
    const outside = path.join(consumer, "Outside.lean");
    const homeAlias = path.join(consumer, "home-alias");
    const fixture = path.join(project, "Fixture.lean");
    const manifest = path.join(project, "lake-manifest.json");
    await mkdir(project);
    await Promise.all(
      Object.entries({
        [fixture]: validProof,
        [outside]: validProof,
        [path.join(home, "Fixture.lean")]: validProof,
        [manifest]:
          '{"version":"1.2.0","packagesDir":".lake/packages","packages":[],"name":"Fixture","lakeDir":".lake"}\n',
        [path.join(project, "lean-toolchain")]:
          "leanprover/lean4:nightly-2026-12-09\n",
        [path.join(project, "lakefile.toml")]:
          'name = "Fixture"\ndefaultTargets = ["Fixture"]\n\n[[lean_lib]]\nname = "Fixture"\n'
      }).map(async ([file, contents]) => {
        await writeFile(file, contents);
      })
    );
    const escaped = path.join(project, "Escaped.lean");
    await Promise.all([
      symlink(home, homeAlias, "dir"),
      symlink(outside, escaped)
    ]);

    const connect = async (
      cleanup: AsyncDisposableStack,
      {
        directory,
        toolchain = "",
        homeDirectory,
        onStderr
      }: {
        directory: string;
        toolchain?: string;
        homeDirectory?: string;
        onStderr?: (chunk: Buffer) => void;
      }
    ) => {
      const { client } = await connectSpawnedClient(
        cleanup,
        spawn(executable, [], {
          env: {
            ...getDefaultEnvironment(),
            ...(homeDirectory === undefined ? {} : { HOME: homeDirectory }),
            LEAN_PLUGIN_PROJECT: directory,
            LEAN_PLUGIN_TOOLCHAIN: toolchain,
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
      directory: project,
      toolchain: LEAN_PLUGIN_TOOLCHAIN,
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
    await Promise.all(
      ["lean", "lake"].map(async (name) => {
        await writeFile(path.join(toolchain, "bin", name), "");
      })
    );
    await Promise.all(
      [
        {
          directory: path.relative(process.cwd(), project),
          invalidFiles: ["../Fixture.lean"]
        },
        {
          directory: path.join(consumer, "missing-project"),
          output: unconfigured
        },
        { directory: outside, toolchain, output: unconfigured },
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
              toolchain: input,
              onStderr(chunk) {
                projectTrace += String(chunk);
              }
            });
            await Promise.all(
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

    const checkProject = async (
      settings: {
        directory: string;
        homeDirectory: string;
        toolchain?: string;
      },
      expected: { status: "unavailable" | "passed"; output: string }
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
      await Promise.all(
        [undefined, "Fixture.lean"].map(async (file) => {
          assert.deepEqual(
            await checkTool(projectClient, file, 10_000),
            expected
          );
        })
      );
    };
    await Promise.all(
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
            { status: "unavailable", output: homeRejected }
          );
        });
      })
    );
    await context.test(
      "reports missing Lean configuration for a separate project",
      async () => {
        await checkProject(
          { directory: project, homeDirectory: homeAlias },
          { status: "unavailable", output: unconfigured }
        );
      }
    );
    await context.test(
      "checks a separate approved project with a stub toolchain",
      { skip: noSandbox },
      async () => {
        const stub = path.join(consumer, "stub-toolchain");
        await mkdir(path.join(stub, "bin"), { recursive: true });
        await Promise.all(
          Object.entries({
            lean: "#!/bin/sh\nprintf 'Lean (version 4.38.0-nightly-2026-12-09, stub)\\n'\n",
            lake: "#!/bin/sh\ncase \"$*\" in\n  check|'lean /project/Fixture.lean') test -f /project/Fixture.lean && printf 'separate project checked\\n' ;;\n  *) exit 1 ;;\nesac\n"
          }).map(async ([name, script]) => {
            await writeFile(path.join(stub, "bin", name), script, {
              mode: 0o700
            });
          })
        );
        await checkProject(
          { directory: project, homeDirectory: homeAlias, toolchain: stub },
          { status: "passed", output: "separate project checked" }
        );
      }
    );

    const invalid = await checkTool(client, "../outside.lean");
    assert.equal(invalid.status, "invalid_input");
    await context.test(
      "elaborates a valid Lean file",
      {
        skip: nativeDiagnostics ? false : proofSkip
      },
      async () => {
        const result = await checkTool(client, "Fixture.lean");
        assert.equal(result.status, "passed", result.output);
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
          path.join(project, "Rejected.lean"),
          `def rejected : Nat := "not a number"\n#eval IO.FS.readFile ${JSON.stringify(outside)}\n#eval IO.FS.writeFile ${JSON.stringify(outside)} "changed"\n`
        );
        const rejected = await checkTool(client, "Rejected.lean");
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
    await context.test(
      "accepts a valid proof",
      { skip: proofSkip },
      async () => {
        const server = createServer((_request, response) => {
          response.end("test endpoint");
        });
        server.listen(0, "127.0.0.1");
        try {
          await once(server, "listening");
          const address = server.address();
          assert.ok(address !== null && typeof address !== "string");
          // Use the system curl on macOS; Linux mounts a smaller tool set.
          if (process.platform === "darwin") {
            await writeFile(
              fixture,
              `${validProof}
#eval do
  let result ← IO.Process.output { cmd := "/usr/bin/curl", args := #["--silent", "--max-time", "2", "http://127.0.0.1:${address.port}"] }
  unless result.exitCode == 7 do
    throw (IO.userError s!"Expected network denial, got curl exit {result.exitCode}")
`
            );
          }
          const result = await checkTool(client);
          assert.equal(result.status, "passed", result.output);
          assert.match(result.output, /Lean default kernel accepts/u);
        } finally {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => {
              if (error === undefined) {
                resolve();
              } else {
                reject(error);
              }
            });
          });
        }
      }
    );
    await context.test(
      "rejects a proof with sorry",
      { skip: proofSkip },
      async () => {
        await writeFile(fixture, "theorem falseClaim : False := sorry\n");
        const result = await checkTool(client);
        assert.equal(result.status, "failed", result.output);
        assert.match(result.output, /sorryAx|sorry/u);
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
      trace.split("[lean-plugin] lean version started").length - 1,
      proofSkip === false ? 4 + Number(nativeDiagnostics) : 0
    );
  }
);
