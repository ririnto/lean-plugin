import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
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
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport
} from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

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
    execFileSync("pnpm", ["pack", "--pack-destination", consumer], {
      stdio: "pipe"
    });
    const [artifact] = await readdir(consumer);
    assert.ok(artifact?.endsWith(".tgz"), "pnpm pack must produce a tarball");
    await writeFile(path.join(consumer, "package.json"), "{}\n");
    execFileSync(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        path.join(consumer, artifact)
      ],
      {
        cwd: consumer,
        stdio: "pipe"
      }
    );

    const server = path.join(
      consumer,
      "node_modules/@ririnto/lean-plugin/dist/server.js"
    );
    for (const value of ["240.5", "239", "601"]) {
      const invalid = spawnSync(process.execPath, [server], {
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
            const probe = spawnSync(
              "/usr/bin/bwrap",
              [
                "--unshare-all",
                "--die-with-parent",
                "--new-session",
                "--ro-bind",
                "/usr",
                "/usr",
                "--ro-bind",
                "/lib",
                "/lib",
                "--ro-bind-try",
                "/lib64",
                "/lib64",
                "--",
                "/usr/bin/true"
              ],
              { encoding: "utf-8", timeout: 5000 }
            );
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

    const client = new Client({
      name: "lean-plugin-consumer",
      version: "0.0.0"
    });
    let traceOutput = "";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [server],
      env: {
        LEAN_PLUGIN_PROJECT: project,
        LEAN_PLUGIN_TRACE: "1",
        ...(LEAN_PLUGIN_TOOLCHAIN === undefined
          ? {}
          : { LEAN_PLUGIN_TOOLCHAIN })
      },
      stderr: "pipe"
    });
    const { stderr } = transport;
    assert.ok(stderr instanceof Readable);
    stderr.on("data", (chunk) => {
      const text = String(chunk);
      traceOutput += text;
      process.stderr.write(text);
    });
    context.after(async () => {
      await client.close();
    });
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, "lean-plugin");

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).toSorted(), [
      "lean_diagnostics",
      "lean_open_verification",
      "lean_verify"
    ]);
    const opener = tools.find(({ name }) => name === "lean_open_verification");
    assert.ok(opener, "the thread entrypoint tool must be registered");
    assert.equal(opener.title, "Lean verification");
    assert.equal(opener.inputSchema.type, "object");
    assert.deepEqual(opener.inputSchema.properties, {});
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

    const appResource = z
      .object({
        contents: z.tuple([
          z.object({
            uri: z.literal(openerMetadata.ui.resourceUri),
            mimeType: z.literal("text/html;profile=mcp-app"),
            text: z.string()
          })
        ])
      })
      .parse(await client.readResource({ uri: openerMetadata.ui.resourceUri }));
    assert.match(
      appResource.contents[0].text,
      /<title>Lean verification<\/title>/u
    );
    assert.match(appResource.contents[0].text, />\s*Verify\s*<\/button>/u);

    const call = async (
      label: string,
      name: "lean_diagnostics" | "lean_verify",
      input: { file?: string },
      connection = client
    ) => {
      process.stderr.write(`[consumer] ${label} (${name})\n`);
      const result = await connection.callTool(
        {
          name,
          arguments: input
        },
        { timeout: 300_000 }
      );
      const message = z
        .tuple([z.object({ type: z.literal("text"), text: z.string() })])
        .parse(result.content);
      const response = z
        .object({ status: z.string(), output: z.string() })
        .parse(JSON.parse(message[0].text));
      assert.equal(result.isError, response.status !== "passed");
      return response;
    };

    const outsideFile = path.join(consumer, "Outside.lean");
    await writeFile(outsideFile, "theorem identity (n : Nat) : n = n := rfl\n");
    await symlink(outsideFile, path.join(project, "Escaped.lean"));
    const withIsolatedVerifier = async (
      projectInput: string,
      check: (connection: Client) => Promise<void>,
      toolchainInput = ""
    ) => {
      const connection = new Client({
        name: "lean-plugin-unavailable-consumer",
        version: "0.0.0"
      });
      const unavailableTransport = new StdioClientTransport({
        command: process.execPath,
        args: [server],
        env: {
          LEAN_PLUGIN_PROJECT: projectInput,
          LEAN_PLUGIN_TOOLCHAIN: toolchainInput,
          LEAN_PLUGIN_TRACE: "1"
        },
        stderr: "pipe"
      });
      const unavailableStderr = unavailableTransport.stderr;
      assert.ok(unavailableStderr instanceof Readable);
      let unavailableTrace = "";
      unavailableStderr.on("data", (chunk) => {
        unavailableTrace += String(chunk);
      });
      try {
        await connection.connect(unavailableTransport);
        await check(connection);
      } finally {
        await connection.close();
        await finished(unavailableStderr, { cleanup: true });
      }
      assert.equal(unavailableTrace, "");
    };
    await withIsolatedVerifier(
      path.relative(process.cwd(), project),
      async (connection) => {
        const [invalid, eligible] = await Promise.all([
          call(
            "reject ineligible path with relative project",
            "lean_diagnostics",
            { file: "../Fixture.lean" },
            connection
          ),
          call(
            "eligible path with relative project",
            "lean_diagnostics",
            { file: "Fixture.lean" },
            connection
          )
        ]);
        assert.equal(eligible.status, "unavailable");
        assert.equal(invalid.status, "invalid_input");
      }
    );
    await withIsolatedVerifier(
      path.join(consumer, "missing-project"),
      async (connection) => {
        assert.deepEqual(
          await call(
            "eligible path with missing absolute project",
            "lean_diagnostics",
            { file: "Fixture.lean" },
            connection
          ),
          {
            status: "unavailable",
            output:
              "Configure absolute project and toolchain paths on Linux with Bubblewrap."
          }
        );
      }
    );
    const fixtureToolchain = path.join(consumer, "fixture-toolchain");
    await mkdir(path.join(fixtureToolchain, "bin"), { recursive: true });
    await Promise.all(
      ["lean", "lake"].map(async (name) => {
        await writeFile(path.join(fixtureToolchain, "bin", name), "");
      })
    );
    await withIsolatedVerifier(
      outsideFile,
      async (connection) => {
        assert.deepEqual(
          await call(
            "eligible path with a file configured as the project",
            "lean_diagnostics",
            { file: "Fixture.lean" },
            connection
          ),
          {
            status: "unavailable",
            output:
              "Configure absolute project and toolchain paths on Linux with Bubblewrap."
          }
        );
      },
      fixtureToolchain
    );
    await withIsolatedVerifier(project, async (connection) => {
      await Promise.all(
        [
          "sub/../Fixture.lean",
          "Escaped.lean",
          outsideFile,
          "Missing.lean"
        ].map(async (file) => {
          const response = await call(
            "reject ineligible path without Lean",
            "lean_diagnostics",
            { file },
            connection
          );
          assert.equal(response.status, "invalid_input", file);
        })
      );
      const eligible = await call(
        "eligible path without Lean",
        "lean_diagnostics",
        { file: "Fixture.lean" },
        connection
      );
      assert.equal(eligible.status, "unavailable");
      const proof = await call(
        "unconfigured proof",
        "lean_verify",
        {},
        connection
      );
      const diagnostic = await call(
        "unconfigured diagnostics",
        "lean_diagnostics",
        { file: "Fixture.lean" },
        connection
      );
      assert.equal(proof.status, "unavailable");
      assert.equal(diagnostic.status, "unavailable");
    });
    await rm(path.join(project, "Escaped.lean"));

    const home = await realpath(consumer);
    const checkProject = async (
      settings: { directory: string; home: string; toolchain: string },
      expected: { status: "unavailable" | "passed"; output: string }
    ) => {
      await using cleanup = new AsyncDisposableStack();
      const child = spawn(
        path.join(consumer, "node_modules", ".bin", "lean-plugin"),
        [],
        {
          env: {
            ...getDefaultEnvironment(),
            HOME: settings.home,
            LEAN_PLUGIN_PROJECT: settings.directory,
            LEAN_PLUGIN_TOOLCHAIN: settings.toolchain
          },
          stdio: ["pipe", "pipe", "inherit"]
        }
      );
      const timer = new AbortController();
      const exited = Promise.allSettled([
        once(child, "exit", { signal: timer.signal })
      ]);
      cleanup.defer(async () => {
        try {
          child.stdin.end();
          if (child.pid !== undefined) {
            const waitForExit = async () =>
              await Promise.race([
                exited,
                delay(5000, null, { signal: timer.signal })
              ]);
            const graceful = await waitForExit();
            if (
              graceful === null &&
              child.exitCode === null &&
              child.signalCode === null
            ) {
              child.kill("SIGKILL");
            }
            assert.equal(
              (graceful ?? (await waitForExit()))?.[0]?.status,
              "fulfilled",
              "The installed server did not emit exit before the cleanup deadline."
            );
            assert.equal(
              child.exitCode,
              0,
              "The installed server must exit cleanly."
            );
          }
        } finally {
          timer.abort();
          child.stdin.destroy();
          child.stdout.destroy();
          child.stdin.removeAllListeners();
          child.stdout.removeAllListeners();
        }
      });
      const connection = new Client({
        name: "lean-project-consumer",
        version: "0.0.0"
      });
      cleanup.defer(async () => {
        await connection.close();
      });
      await once(child, "spawn");
      await connection.connect(
        new StdioServerTransport(child.stdout, child.stdin),
        { timeout: 5000 }
      );
      const invalid = await connection.callTool(
        { name: "lean_diagnostics", arguments: { file: "../outside.lean" } },
        { timeout: 10_000 }
      );
      assert.deepEqual(invalid.structuredContent, {
        status: "invalid_input",
        output:
          "Choose an existing project-relative .lean file without symlink components."
      });
      const [proof, diagnostic] = await Promise.all([
        connection.callTool(
          { name: "lean_verify", arguments: {} },
          { timeout: 10_000 }
        ),
        connection.callTool(
          { name: "lean_diagnostics", arguments: { file: "Fixture.lean" } },
          { timeout: 10_000 }
        )
      ]);
      assert.deepEqual(
        {
          proof: proof.structuredContent,
          diagnostic: diagnostic.structuredContent
        },
        { proof: expected, diagnostic: expected }
      );
      for (const result of [proof, diagnostic]) {
        assert.deepEqual(result.content, [
          { type: "text", text: JSON.stringify(result.structuredContent) }
        ]);
        assert.equal(result.isError, expected.status === "unavailable");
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
            {
              status: "unavailable",
              output:
                "Choose a separate project directory instead of the home directory."
            }
          );
        });
      })
    );
    await context.test(
      "reports missing Lean configuration for a separate project",
      async () => {
        await checkProject(
          { directory: project, home: homeAlias, toolchain: "" },
          {
            status: "unavailable",
            output:
              "Configure absolute project and toolchain paths on Linux with Bubblewrap."
          }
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
    const outside = await call(
      "reject path outside workspace",
      "lean_diagnostics",
      { file: "../outside.lean" }
    );
    assert.equal(outside.status, "invalid_input");
    await context.test(
      "elaborates a valid Lean file",
      { skip: proofSkip },
      async () => {
        const diagnostic = await call("elaborate fixture", "lean_diagnostics", {
          file: "Fixture.lean"
        });
        assert.equal(diagnostic.status, "passed", diagnostic.output);
      }
    );
    await context.test(
      "accepts a valid proof",
      { skip: proofSkip },
      async () => {
        const checked = await call("accept valid proof", "lean_verify", {});
        assert.equal(checked.status, "passed", checked.output);
      }
    );
    await context.test(
      "rejects a proof with sorry",
      { skip: proofSkip },
      async () => {
        await writeFile(
          path.join(project, "Fixture.lean"),
          "theorem falseClaim : False := sorry\n"
        );
        const rejected = await call(
          "reject proof with sorry",
          "lean_verify",
          {}
        );
        assert.equal(rejected.status, "failed", rejected.output);
        assert.match(rejected.output, /sorryAx|sorry/u);
      }
    );
    await context.test(
      "reports a missing Lake manifest after the Lean probe",
      { skip: proofSkip },
      async () => {
        await rm(path.join(project, "lake-manifest.json"));
        const unprepared = await call(
          "report missing manifest",
          "lean_verify",
          {}
        );
        assert.equal(unprepared.status, "unavailable", unprepared.output);
        assert.match(unprepared.output, /lake-manifest\.json/u);
      }
    );

    await client.close();
    await finished(stderr, { cleanup: true });
    assert.equal(
      traceOutput.split("[lean-plugin] lean version started").length - 1,
      proofSkip === false ? 4 : 0,
      "only the explicit verification calls and eligible diagnostic can start verifier phases"
    );
  }
);
