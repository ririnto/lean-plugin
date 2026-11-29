import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

const repo = fileURLToPath(new URL("..", import.meta.url));

await test(
  "the package manager's installed command serves MCP over stdio",
  { timeout: 150_000 },
  async (context) => {
    const consumer = await mkdtemp(path.join(tmpdir(), "lean-plugin-command-"));
    context.after(async () => {
      await rm(consumer, { recursive: true, force: true });
    });
    const source = path.join(consumer, "source");
    await cp(repo, source, {
      recursive: true,
      filter: (file) =>
        ![".git", "dist", "node_modules"].includes(path.relative(repo, file))
    });
    await Promise.all([
      symlink(
        path.join(repo, "node_modules"),
        path.join(source, "node_modules"),
        "junction"
      ),
      writeFile(path.join(consumer, "package.json"), "{}\n")
    ]);
    const artifact = path.join(consumer, "lean-plugin.tgz");
    execFileSync("pnpm", ["pack", "--out", artifact], {
      cwd: source,
      stdio: "pipe",
      timeout: 60_000
    });
    execFileSync(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", artifact],
      {
        cwd: consumer,
        stdio: "pipe",
        timeout: 60_000
      }
    );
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
