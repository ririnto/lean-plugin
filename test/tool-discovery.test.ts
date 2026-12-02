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

const descriptions = [
  {
    name: "diagnostic description identifies one Lean source file",
    tool: "lean_diagnostics",
    patterns: [/elaborate (?:a|one) project-relative Lean source file/iu]
  },
  {
    name: "diagnostic description distinguishes proof verification",
    tool: "lean_diagnostics",
    patterns: [/successful result is not proof verification/iu]
  },
  {
    name: "verification description identifies the default targets",
    tool: "lean_verify",
    patterns: [/default targets/iu]
  },
  {
    name: "verification description reports kernel replay and standard axioms",
    tool: "lean_verify",
    patterns: [/kernel replay and standard-axiom checks/iu]
  },
  {
    name: "diagnostic description gives fixed timeout guidance",
    tool: "lean_diagnostics",
    patterns: [
      /lake diagnostics phase has a fixed 120-second limit/iu,
      /client timeout to also cover workspace copying and the lean version probe/iu
    ]
  },
  {
    name: "verification description gives configurable timeout guidance",
    tool: "lean_verify",
    patterns: [
      /Lake check phase defaults to 240 seconds and can be set to 240–600 seconds at server startup with LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS/u,
      /client timeout above the selected limit plus 25 seconds for sandbox probes, and allow additional time for workspace copying/iu
    ]
  }
];
await Promise.all(
  descriptions.map(async ({ name, tool, patterns }) => {
    await test(name, () => {
      for (const pattern of patterns) {
        assert.match(findTool(tool).description ?? "", pattern);
      }
    });
  })
);
