import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";

import { registerLeanTools } from "../apps/mcp/src/mcp-tools.ts";

await test("discovering server capabilities does not start a Lean check", async (context) => {
  const client = new Client({
    name: "lean-plugin-discovery-test",
    version: "0.0.0"
  });
  const server = new McpServer({
    name: "@lean-plugin/mcp",
    version: "0.0.0"
  });
  const check = context.mock.fn(() => {
    assert.fail("Tool discovery must not start a Lean check.");
  });
  registerLeanTools(server, check);
  context.after(async () => {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  if (client.getServerCapabilities()?.tools !== undefined) {
    const { tools } = await client.listTools();
    const diagnostics = tools.find(({ name }) => name === "lean_diagnostics");
    const verification = tools.find(({ name }) => name === "lean_verify");
    const opener = tools.find(({ name }) => name === "lean_open_verification");
    for (const tool of [diagnostics, verification]) {
      assert.partialDeepStrictEqual(tool?.annotations, {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false
      });
      assert.partialDeepStrictEqual(tool?.outputSchema, {
        required: ["status", "output"],
        properties: {
          status: {
            enum: ["failed", "invalid_input", "passed", "unavailable"]
          },
          output: { type: "string" }
        }
      });
    }
    assert.match(diagnostics?.description ?? "", /lean_verify/u);
    assert.match(verification?.description ?? "", /lean_diagnostics/u);
    assert.partialDeepStrictEqual(opener, {
      annotations: { readOnlyHint: true, openWorldHint: false },
      outputSchema: { properties: { project: { type: "string" } } },
      _meta: { ui: { visibility: ["app"] } }
    });
    assert.partialDeepStrictEqual(diagnostics?.outputSchema, {
      properties: {
        diagnostics: { type: "array" },
        diagnosticsTruncated: { type: "boolean" }
      }
    });
    assert.equal(
      Object.hasOwn(
        verification?.outputSchema?.properties ?? {},
        "diagnostics"
      ),
      false
    );
  }
  await client.listResources();
  assert.equal(check.mock.callCount(), 0);
});
