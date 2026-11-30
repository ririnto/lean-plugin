import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

const toolNames = ["lean_diagnostics", "lean_verify"] as const;
const repo = fileURLToPath(new URL("..", import.meta.url));

const checkResult = async (
  client: Client,
  name: (typeof toolNames)[number],
  status: string
) => {
  const { content, isError, structuredContent } = await client.callTool(
    {
      name,
      arguments: name === "lean_diagnostics" ? { file: "Fixture.lean" } : {}
    },
    { timeout: 300_000 }
  );
  assert.equal(content.length, 1);
  const [message] = content;
  assert.ok(message?.type === "text");
  assert.deepEqual(structuredContent, JSON.parse(message.text));
  assert.equal(
    z
      .object({ status: z.string(), output: z.string() })
      .parse(structuredContent).status,
    status,
    message.text
  );
  assert.equal(isError, status !== "passed");
};

await test(
  "the installed tools advertise and return structured Lean results",
  { timeout: 750_000 },
  async (context) => {
    const consumer = await mkdtemp(path.join(tmpdir(), "lean-plugin-output-"));
    const source = path.join(consumer, "source");
    const project = path.join(consumer, "project");
    context.after(async () => {
      await rm(consumer, { recursive: true, force: true });
    });
    await Promise.all([mkdir(source), mkdir(project)]);
    await Promise.all([
      ...[
        "assets",
        "package.json",
        "pnpm-workspace.yaml",
        "src",
        "tsconfig.json"
      ].map(async (entry) => {
        await cp(path.join(repo, entry), path.join(source, entry), {
          recursive: true
        });
      }),
      symlink(
        path.join(repo, "node_modules"),
        path.join(source, "node_modules"),
        "junction"
      ),
      writeFile(path.join(consumer, "package.json"), "{}\n"),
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
    execFileSync("pnpm", ["pack", "--pack-destination", consumer], {
      cwd: source,
      stdio: "pipe"
    });
    const artifact =
      (await readdir(consumer).then((entries) =>
        entries.find((entry) => entry.endsWith(".tgz"))
      )) ?? null;
    assert.ok(typeof artifact === "string");
    execFileSync(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        path.join(consumer, artifact)
      ],
      { cwd: consumer, stdio: "pipe" }
    );
    const withClient = async (
      toolchain: string,
      run: (client: Client) => Promise<void>
    ) => {
      const client = new Client({
        name: "lean-plugin-output-test",
        version: "0.0.0"
      });
      try {
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              path.join(
                consumer,
                "node_modules/@ririnto/lean-plugin/dist/server.js"
              )
            ],
            env: {
              LEAN_PLUGIN_PROJECT: project,
              LEAN_PLUGIN_TOOLCHAIN: toolchain
            }
          })
        );
        await run(client);
      } finally {
        await client.close();
      }
    };
    await withClient("", async (client) => {
      const { tools } = await client.listTools();
      for (const name of toolNames) {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema;
        assert.ok(schema, `${name} must advertise an output schema`);
        assert.equal(schema.type, "object");
        assert.deepEqual(
          z.array(z.string()).parse(schema.required).toSorted(),
          ["output", "status"]
        );
        const properties = z
          .object({ status: z.unknown(), output: z.unknown() })
          .parse(schema.properties);
        assert.deepEqual(
          properties.status,
          {
            type: "string",
            enum: ["failed", "invalid_input", "passed", "unavailable"]
          },
          "status schema"
        );
        assert.deepEqual(properties.output, { type: "string" });
      }
      await Promise.all(
        toolNames.map(async (name) => {
          await checkResult(client, name, "unavailable");
        })
      );
    });
    const { LEAN_PLUGIN_TOOLCHAIN = "" } = process.env;
    const proofSkip =
      process.platform === "linux" && LEAN_PLUGIN_TOOLCHAIN !== ""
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
        : "Lean checks require Linux and LEAN_PLUGIN_TOOLCHAIN.";
    await context.test(
      "returns a structured passed result",
      { skip: proofSkip },
      async () => {
        await withClient(LEAN_PLUGIN_TOOLCHAIN, async (client) => {
          await checkResult(client, "lean_diagnostics", "passed");
        });
      }
    );
    await context.test(
      "returns a structured failed result",
      { skip: proofSkip },
      async () => {
        await withClient(LEAN_PLUGIN_TOOLCHAIN, async (client) => {
          await writeFile(
            path.join(project, "Fixture.lean"),
            "theorem falseClaim : False := sorry\n"
          );
          await checkResult(client, "lean_verify", "failed");
        });
      }
    );
  }
);
