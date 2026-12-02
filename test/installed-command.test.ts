import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { z } from "zod/v4";

import { installPackage } from "./support/install.ts";
import { withInstalledClient } from "./support/mcp.ts";

await test(
  "the package manager's installed command serves MCP over stdio",
  { timeout: 150_000 },
  async (context) => {
    const consumer = await mkdtemp(path.join(tmpdir(), "lean-plugin-command-"));
    context.after(async () => {
      await rm(consumer, { recursive: true, force: true });
    });
    await withInstalledClient(
      {
        name: "lean-plugin-installed-command",
        transport: { command: await installPackage(consumer), cwd: consumer }
      },
      async (client) => {
        const { tools } = await client.listTools();
        const [diagnostics, report, verification] = tools.toSorted((a, b) =>
          a.name.localeCompare(b.name)
        );
        assert.equal(tools.length, 3);
        assert.equal(diagnostics?.name, "lean_diagnostics");
        assert.equal(report?.name, "lean_open_verification");
        assert.equal(verification?.name, "lean_verify");
        assert.equal(report.inputSchema.type, "object");
        assert.deepEqual(report.inputSchema.properties, {});
        assert.equal(report.inputSchema.required, undefined);
        assert.equal(Object.hasOwn(report, "outputSchema"), false);
        assert.deepEqual(diagnostics.inputSchema.properties, {
          file: { type: "string", minLength: 1 }
        });
        assert.deepEqual(verification.inputSchema.properties, {});
        for (const tool of [diagnostics, verification]) {
          assert.equal(tool.inputSchema.type, "object", tool.name);
          assert.equal(tool.outputSchema?.type, "object", tool.name);
          assert.deepEqual(
            z.array(z.string()).parse(tool.outputSchema?.required).toSorted(),
            ["output", "status"],
            tool.name
          );
          assert.deepEqual(
            tool.outputSchema?.properties,
            {
              status: {
                type: "string",
                enum: ["failed", "invalid_input", "passed", "unavailable"]
              },
              output: { type: "string" }
            },
            tool.name
          );
        }
        const { isError, structuredContent } = await client.callTool({
          name: "lean_verify",
          arguments: {}
        });
        assert.equal(isError, true);
        assert.equal(
          z.object({ status: z.string() }).parse(structuredContent).status,
          "unavailable"
        );
        assert.deepEqual(await client.ping(), {});
      }
    );
  }
);
