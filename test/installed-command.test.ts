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
        if (process.platform === "linux" || process.platform === "darwin") {
          const { tools } = await client.listTools();
          const names = new Set(tools.map(({ name }) => name));
          assert.ok(names.has("lean_diagnostics"));
          assert.equal(names.has("lean_verify"), process.platform === "linux");
          assert.equal(
            names.has("lean_open_verification"),
            process.platform === "linux"
          );
          const { isError, structuredContent } = await client.callTool(
            process.platform === "linux"
              ? { name: "lean_verify", arguments: {} }
              : {
                  name: "lean_diagnostics",
                  arguments: { file: "Fixture.lean" }
                }
          );
          assert.equal(isError, true);
          assert.equal(
            z.object({ status: z.string() }).parse(structuredContent).status,
            "unavailable"
          );
        } else {
          assert.equal(client.getServerCapabilities()?.tools, undefined);
        }
        const { resources } = await client.listResources();
        assert.equal(
          resources.some(({ uri }) => uri === "ui://lean-plugin/verification"),
          process.platform === "linux"
        );
        const skills = resources.filter(
          ({ mimeType }) => mimeType === "text/markdown"
        );
        const skillNames = [
          "lean-bisect",
          "lean-mwe",
          "lean-pr",
          "lean-proof",
          "lean-setup",
          "mathlib-build",
          "mathlib-pr",
          "mathlib-review",
          "nightly-testing"
        ];
        assert.deepEqual(skills.map(({ name }) => name).toSorted(), skillNames);
        await Promise.all(
          skills.map(async ({ uri, name }) => {
            const { contents } = await client.readResource({ uri });
            assert.equal(contents.length, 1);
            const [document] = contents;
            assert.equal(document.uri, uri);
            assert.equal(document.mimeType, "text/markdown");
            assert.ok("text" in document && typeof document.text === "string");
            assert.ok(
              document.text.startsWith(
                `---\nname: ${name === "lean-setup" ? "lean4-setup" : name}\n`
              )
            );
            assert.match(document.text, /\n# \S/u);
          })
        );
        assert.deepEqual(await client.ping(), {});
      }
    );
  }
);
