import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";

import { registerLeanTools } from "../src/mcp-tools.ts";

await test("listing tools does not start a Lean check", async (context) => {
  const client = new Client({
    name: "lean-plugin-discovery-test",
    version: "0.0.0"
  });
  const server = new McpServer({ name: "lean-plugin", version: "0.0.0" });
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
  await client.listTools();
  assert.equal(check.mock.callCount(), 0);
});
