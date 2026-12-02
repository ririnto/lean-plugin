import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport
} from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

import { installPackage } from "./support/install.ts";
import { checkTool, connectSpawnedClient } from "./support/mcp.ts";
import { probeSandbox } from "./support/sandbox.ts";

const unconfigured =
  "Configure absolute project and toolchain paths on Linux with Bubblewrap.";
const homeRejected =
  "Choose a separate project directory instead of the home directory.";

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

    const { LEAN_PLUGIN_TOOLCHAIN } = process.env;
    const sandboxSkip =
      process.platform === "linux"
        ? (() => {
            const probe = probeSandbox();
            return probe.status === 0
              ? false
              : `Bubblewrap cannot start: ${probe.error?.message ?? (probe.stderr.trim() || `status ${probe.status}, signal ${probe.signal}`)}`;
          })()
        : "Bubblewrap requires Linux.";
    const proofSkip =
      (LEAN_PLUGIN_TOOLCHAIN ?? "") === ""
        ? "Lean checks require Linux and LEAN_PLUGIN_TOOLCHAIN."
        : sandboxSkip;
    const project = path.join(consumer, "fixture");
    await mkdir(project);
    await Promise.all([
      writeFile(
        path.join(project, "lean-toolchain"),
        "leanprover/lean4:v4.36.0\n"
      ),
      writeFile(
        path.join(project, "lakefile.toml"),
        'name = "Fixture"\ndefaultTargets = ["Fixture"]\n\n[[lean_lib]]\nname = "Fixture"\n'
      ),
      writeFile(
        path.join(project, "lake-manifest.json"),
        '{"version":"1.2.0","packagesDir":".lake/packages","packages":[],"name":"Fixture","lakeDir":".lake"}\n'
      ),
      writeFile(
        path.join(project, "Fixture.lean"),
        "theorem identity (n : Nat) : n = n := rfl\n"
      )
    ]);

    const connect = async (directory: string, toolchain: string) => {
      const client = new Client({
        name: "lean-plugin-consumer",
        version: "0.0.0"
      });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [executable],
        env: {
          LEAN_PLUGIN_PROJECT: directory,
          LEAN_PLUGIN_TOOLCHAIN: toolchain,
          LEAN_PLUGIN_TRACE: "1"
        },
        stderr: "pipe"
      });
      const { stderr } = transport;
      assert.ok(stderr instanceof Readable);
      let trace = "";
      stderr.on("data", (chunk) => {
        trace += String(chunk);
      });
      let closed: Promise<string> | undefined;
      const close = async () =>
        await (closed ??= (async () => {
          await client.close();
          await finished(stderr, { cleanup: true });
          return trace;
        })());
      try {
        await client.connect(transport);
      } catch (error) {
        await close();
        throw error;
      }
      return { client, close };
    };
    const { client, close } = await connect(
      project,
      LEAN_PLUGIN_TOOLCHAIN ?? ""
    );
    await using connectionCleanup = new AsyncDisposableStack();
    connectionCleanup.defer(async () => {
      await close();
    });
    assert.equal(client.getServerVersion()?.name, "lean-plugin");

    const { tools } = await client.listTools();
    const opener = tools.find(({ name }) => name === "lean_open_verification");
    assert.equal(opener?.title, "Lean verification");
    const openerMetadata = z
      .object({
        ui: z.object({
          resourceUri: z.literal("ui://lean-plugin/verification"),
          visibility: z.tuple([z.literal("app")])
        }),
        "openai/ui": z.object({
          entrypoints: z.tuple([z.object({ type: z.literal("thread") })])
        })
      })
      .parse(opener._meta);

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

    const uri = openerMetadata.ui.resourceUri;
    const { contents } = await client.readResource({ uri });
    assert.equal(contents.length, 1);
    const [resource] = contents;
    assert.equal(resource?.uri, uri);
    assert.equal(resource.mimeType, "text/html;profile=mcp-app");
    assert.ok("text" in resource && typeof resource.text === "string");
    assert.match(resource.text, /<title>Lean verification<\/title>/u);
    assert.match(resource.text, />\s*Verify\s*<\/button>/u);

    const outsideFile = path.join(consumer, "Outside.lean");
    await writeFile(outsideFile, "theorem identity (n : Nat) : n = n := rfl\n");
    await symlink(outsideFile, path.join(project, "Escaped.lean"));
    const fixtureToolchain = path.join(consumer, "fixture-toolchain");
    await mkdir(path.join(fixtureToolchain, "bin"), { recursive: true });
    await Promise.all(
      ["lean", "lake"].map(async (name) => {
        await writeFile(path.join(fixtureToolchain, "bin", name), "");
      })
    );
    const projectInputs = [
      {
        directory: path.relative(process.cwd(), project),
        invalidFiles: ["../Fixture.lean"]
      },
      {
        directory: path.join(consumer, "missing-project"),
        output: unconfigured
      },
      {
        directory: outsideFile,
        toolchain: fixtureToolchain,
        output: unconfigured
      },
      {
        directory: project,
        invalidFiles: [
          "sub/../Fixture.lean",
          "Escaped.lean",
          outsideFile,
          "Missing.lean"
        ],
        checkProof: true
      }
    ];
    let checked = Promise.resolve();
    for (const {
      directory,
      toolchain = "",
      invalidFiles = [],
      checkProof,
      output
    } of projectInputs) {
      const previous = checked;
      checked = (async () => {
        await previous;
        const { client: connection, close: closeConnection } = await connect(
          directory,
          toolchain
        );
        try {
          await Promise.all(
            invalidFiles.map(async (file) => {
              const result = await checkTool(connection, file);
              assert.equal(result.status, "invalid_input", file);
            })
          );
          const result = await checkTool(connection, "Fixture.lean");
          assert.equal(result.status, "unavailable", directory);
          if (output !== undefined) {
            assert.equal(result.output, output, directory);
          }
          if (checkProof === true) {
            const proof = await checkTool(connection);
            assert.equal(proof.status, "unavailable");
          }
        } finally {
          assert.equal(await closeConnection(), "");
        }
      })();
    }
    await checked;
    await rm(path.join(project, "Escaped.lean"));

    const home = await realpath(consumer);
    const checkProject = async (
      settings: { directory: string; home: string; toolchain: string },
      expected: { status: "unavailable" | "passed"; output: string }
    ) => {
      await using cleanup = new AsyncDisposableStack();
      const child = spawn(executable, [], {
        env: {
          ...getDefaultEnvironment(),
          HOME: settings.home,
          LEAN_PLUGIN_PROJECT: settings.directory,
          LEAN_PLUGIN_TOOLCHAIN: settings.toolchain
        },
        stdio: ["pipe", "pipe", "inherit"]
      });
      const { client: connection } = await connectSpawnedClient(
        cleanup,
        child,
        {
          name: "lean-project-consumer",
          version: "0.0.0",
          cleanExit: true
        }
      );
      assert.deepEqual(await checkTool(connection, "../outside.lean", 10_000), {
        status: "invalid_input",
        output:
          "Choose an existing project-relative .lean file without symlink components."
      });
      for (const result of await Promise.all([
        checkTool(connection, undefined, 10_000),
        checkTool(connection, "Fixture.lean", 10_000)
      ])) {
        assert.deepEqual(result, expected);
      }
    };
    const homeAlias = path.join(consumer, "home-alias");
    await symlink(home, homeAlias, "dir");
    await writeFile(
      path.join(home, "Fixture.lean"),
      "theorem identity (n : Nat) : n = n := rfl\n"
    );
    await Promise.all(
      (
        [
          ["canonical HOME", home],
          ["symlinked HOME", homeAlias],
          ["HOME with a trailing separator", `${home}${path.sep}`]
        ] as const
      ).map(async ([label, homeInput]) => {
        await context.test(`rejects ${label} as the project`, async () => {
          await checkProject(
            { directory: home, home: homeInput, toolchain: "" },
            { status: "unavailable", output: homeRejected }
          );
        });
      })
    );
    await context.test(
      "reports missing Lean configuration for a separate project",
      async () => {
        await checkProject(
          { directory: project, home: homeAlias, toolchain: "" },
          { status: "unavailable", output: unconfigured }
        );
      }
    );
    await context.test(
      "checks a separate approved project with a stub toolchain",
      { skip: sandboxSkip },
      async () => {
        const stub = path.join(consumer, "stub-toolchain");
        await mkdir(path.join(stub, "bin"), { recursive: true });
        await writeFile(
          path.join(stub, "bin", "lean"),
          "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
          { mode: 0o700 }
        );
        await writeFile(
          path.join(stub, "bin", "lake"),
          "#!/bin/sh\ncase \"$*\" in\n  check|'lean /project/Fixture.lean') test -f /project/Fixture.lean && printf 'separate project checked\\n' ;;\n  *) exit 1 ;;\nesac\n",
          { mode: 0o700 }
        );
        await checkProject(
          { directory: project, home: homeAlias, toolchain: stub },
          { status: "passed", output: "separate project checked" }
        );
      }
    );
    const outside = await checkTool(client, "../outside.lean");
    assert.equal(outside.status, "invalid_input");
    const proofCases = [
      {
        name: "elaborates a valid Lean file",
        file: "Fixture.lean",
        status: "passed"
      },
      { name: "accepts a valid proof", status: "passed" },
      {
        name: "rejects a proof with sorry",
        before: async () => {
          await writeFile(
            path.join(project, "Fixture.lean"),
            "theorem falseClaim : False := sorry\n"
          );
        },
        status: "failed",
        output: /sorryAx|sorry/u
      },
      {
        name: "reports a missing Lake manifest after the Lean probe",
        before: async () => {
          await rm(path.join(project, "lake-manifest.json"));
        },
        status: "unavailable",
        output: /lake-manifest\.json/u
      }
    ];
    await Promise.all(
      proofCases.map(async ({ name, file, status, before, output }) => {
        await context.test(name, { skip: proofSkip }, async () => {
          await before?.();
          const result = await checkTool(client, file);
          assert.equal(result.status, status, result.output);
          if (output !== undefined) {
            assert.match(result.output, output);
          }
        });
      })
    );

    const trace = await close();
    assert.equal(
      trace.split("[lean-plugin] lean version started").length - 1,
      proofSkip === false ? 4 : 0,
      "only the explicit verification calls and eligible diagnostic can start verifier phases"
    );
  }
);
