import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

import { registerLeanTools } from "../src/mcp-tools.ts";

const client = new Client({
  name: "lean-plugin-discovery-test",
  version: "0.0.0"
});
const server = new McpServer({ name: "lean-plugin", version: "0.0.0" });
registerLeanTools(server, () => {
  assert.fail("Tool discovery must not start a Lean check.");
});

let tools: Awaited<ReturnType<Client["listTools"]>>["tools"];
before(async () => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  ({ tools } = await client.listTools());
});

after(async () => {
  try {
    await client.close();
  } finally {
    await server.close();
  }
});

const findTool = (name: string) => {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `Expected to discover ${name}`);
  return tool;
};

await test("tool discovery preserves the names and schemas", () => {
  assert.deepEqual(tools.map(({ name }) => name).toSorted(), [
    "lean_diagnostics",
    "lean_open_verification",
    "lean_verify"
  ]);
  const diagnostics = findTool("lean_diagnostics");
  const report = findTool("lean_open_verification");
  const verification = findTool("lean_verify");
  assert.deepEqual(diagnostics.inputSchema.properties, {
    file: { type: "string", minLength: 1 }
  });
  assert.equal(report.inputSchema.type, "object");
  assert.deepEqual(report.inputSchema.properties, {});
  assert.equal(report.inputSchema.required, undefined);
  assert.equal(Object.hasOwn(report, "outputSchema"), false);
  assert.deepEqual(verification.inputSchema.properties, {});
  for (const tool of [diagnostics, verification]) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.outputSchema?.type, "object");
    assert.deepEqual(
      z.array(z.string()).parse(tool.outputSchema?.required).toSorted(),
      ["output", "status"]
    );
    assert.deepEqual(tool.outputSchema?.properties, {
      status: {
        type: "string",
        enum: ["failed", "invalid_input", "passed", "unavailable"]
      },
      output: { type: "string" }
    });
  }
});

await test("diagnostic description identifies one Lean source file", () => {
  assert.match(
    findTool("lean_diagnostics").description ?? "",
    /elaborate (?:a|one) project-relative Lean source file/iu
  );
});

await test("diagnostic description distinguishes proof verification", () => {
  assert.match(
    findTool("lean_diagnostics").description ?? "",
    /successful result is not proof verification/iu
  );
});

await test("verification description identifies the default targets", () => {
  assert.match(findTool("lean_verify").description ?? "", /default targets/iu);
});

await test("verification description reports kernel replay and standard axioms", () => {
  assert.match(
    findTool("lean_verify").description ?? "",
    /kernel replay and standard-axiom checks/iu
  );
});

await test("diagnostic description gives fixed timeout guidance", () => {
  const description = findTool("lean_diagnostics").description ?? "";
  assert.match(
    description,
    /lake diagnostics phase has a fixed 120-second limit/iu
  );
  assert.match(
    description,
    /client timeout to also cover workspace copying and the lean version probe/iu
  );
});

await test("verification description gives configurable timeout guidance", () => {
  const description = findTool("lean_verify").description ?? "";
  assert.match(
    description,
    /Lake check phase defaults to 240 seconds and can be set to 240–600 seconds at server startup with LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS/u
  );
  assert.match(
    description,
    /client timeout above the selected limit plus 25 seconds for sandbox probes, and allow additional time for workspace copying/iu
  );
});
