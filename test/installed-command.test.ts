import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

import { installPackage } from "../test-support/package.ts";

await test(
  "the package manager's installed command serves MCP over stdio",
  { timeout: 150_000 },
  async (context) => {
    const consumer = await mkdtemp(path.join(tmpdir(), "lean-plugin-command-"));
    context.after(async () => {
      await rm(consumer, { recursive: true, force: true });
    });
    await installPackage(consumer);
    const client = new Client({
      name: "lean-plugin-installed-command",
      version: "0.0.0"
    });
    try {
      await client.connect(
        new StdioClientTransport({
          command: path.join(consumer, "node_modules", ".bin", "lean-plugin"),
          cwd: consumer
        })
      );
      const { tools } = await client.listTools();
      assert.ok(tools.some(({ name }) => name === "lean_diagnostics"));
      assert.ok(tools.some(({ name }) => name === "lean_verify"));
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
    } finally {
      await client.close();
    }
  }
);
