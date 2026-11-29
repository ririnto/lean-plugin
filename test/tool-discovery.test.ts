import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

const repo = fileURLToPath(new URL("..", import.meta.url));

await test(
  "the installed tools describe the checks they perform",
  { timeout: 60_000 },
  async (context) => {
    const consumer = await mkdtemp(
      path.join(tmpdir(), "lean-plugin-discovery-")
    );
    context.after(async () => {
      await rm(consumer, { recursive: true, force: true });
    });
    const source = path.join(consumer, "source");
    await mkdir(source);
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
      writeFile(path.join(consumer, "package.json"), "{}\n")
    ]);
    execFileSync("pnpm", ["pack", "--pack-destination", consumer], {
      cwd: source,
      stdio: "pipe"
    });
    const artifact =
      (await readdir(consumer).then((names) =>
        names.find((name) => name.endsWith(".tgz"))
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
    const client = new Client({
      name: "lean-plugin-discovery-test",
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
          ]
        })
      );
      const { tools } = await client.listTools();
      const diagnostics = tools.find(
        (tool) => tool.name === "lean_diagnostics"
      );
      const verification = tools.find((tool) => tool.name === "lean_verify");
      assert.ok(diagnostics);
      assert.ok(verification);
      assert.deepEqual(diagnostics.inputSchema.properties, {
        file: { type: "string", minLength: 1 }
      });
      assert.deepEqual(verification.inputSchema.properties, {});
      for (const tool of [diagnostics, verification]) {
        assert.equal(tool.inputSchema.type, "object");
        assert.equal(tool.outputSchema?.type, "object");
        assert.deepEqual(
          z.array(z.string()).parse(tool.outputSchema?.required).toSorted(),
          ["output", "status"]
        );
      }
      assert.match(
        diagnostics.description ?? "",
        /elaborate one .* Lean source file/iu
      );
      assert.match(
        diagnostics.description ?? "",
        /successful result is not proof verification/iu
      );
      assert.match(verification.description ?? "", /default targets/iu);
      assert.match(
        verification.description ?? "",
        /kernel replay and standard-axiom checks/iu
      );
    } finally {
      await client.close();
    }
  }
);
