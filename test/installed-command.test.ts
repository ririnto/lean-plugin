import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposable, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

import { z } from "zod/v4";

import metadata from "../apps/mcp/package.json" with { type: "json" };
import { installPackage } from "./support/install.ts";
import { withInstalledClient } from "./support/mcp.ts";

await test(
  "the package manager's installed command serves MCP over stdio",
  { timeout: 150_000 },
  async () => {
    await using directory = await mkdtempDisposable(
      path.join(tmpdir(), "lean-plugin-command-")
    );
    const consumer = directory.path;
    const command = await installPackage(consumer);
    const child = fork(command, [], {
      cwd: consumer,
      stdio: ["pipe", "pipe", "pipe", "ipc"]
    });
    try {
      assert.ok(child.stdin && child.stdout && child.stderr);
      child.stderr.resume();
      const response = once(child.stdout, "data", {
        signal: AbortSignal.timeout(10_000)
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "disconnect-test", version: "1" }
          }
        })}\n`
      );
      await response;
      const exit = once(child, "exit", { signal: AbortSignal.timeout(10_000) });
      child.disconnect();
      assert.deepEqual(await exit, [0, null]);
    } finally {
      child.kill();
    }
    const disconnected = fork(command, [], {
      cwd: consumer,
      stdio: ["pipe", "pipe", "pipe", "ipc"]
    });
    try {
      const exit = once(disconnected, "exit", {
        signal: AbortSignal.timeout(10_000)
      });
      disconnected.disconnect();
      assert.deepEqual(await exit, [0, null]);
    } finally {
      disconnected.kill();
    }
    const installed = path.join(
      consumer,
      "node_modules",
      "@lean-plugin",
      "mcp"
    );
    const bundled = path.join(installed, "dist", "lean-skills");
    const archive = await readFile(
      new URL("../assets/lean-skills.tar.gz", import.meta.url)
    );
    const tarHeaderAndCommentBytes = 1024;
    const commit = execFileSync("git", ["get-tar-commit-id"], {
      input: gunzipSync(archive).subarray(0, tarHeaderAndCommentBytes),
      encoding: "utf-8"
    }).trim();
    assert.match(commit, /^[0-9a-f]{40}$/u);
    const readme = await readFile(path.join(installed, "README.md"), "utf-8");
    assert.ok(
      readme.includes(`https://github.com/leanprover/skills/tree/${commit}`),
      "The packaged README must cite the commit recorded in the skill archive."
    );
    assert.match(
      await readFile(path.join(bundled, "LICENSE"), "utf-8"),
      /Apache License/u
    );
    await withInstalledClient(
      {
        name: "lean-plugin-installed-command",
        transport: { command, cwd: consumer }
      },
      async (client) => {
        assert.deepEqual(client.getServerVersion(), {
          name: "@lean-plugin/mcp",
          version: metadata.version
        });
        const instructions = client.getInstructions() ?? "";
        assert.match(instructions, /resources\/list/u);
        if (process.platform === "linux" || process.platform === "darwin") {
          assert.match(instructions, /lean_diagnostics/u);
          assert.match(instructions, /lean_verify/u);
          const { tools } = await client.listTools();
          const names = new Set(tools.map(({ name }) => name));
          assert.ok(names.has("lean_diagnostics"));
          assert.ok(names.has("lean_verify"));
          assert.ok(names.has("lean_open_verification"));
          const { isError, structuredContent } = await client.callTool({
            name: "lean_verify",
            arguments: {}
          });
          assert.equal(isError, true);
          assert.equal(
            z.object({ status: z.string() }).parse(structuredContent).status,
            "unavailable"
          );
        } else {
          assert.doesNotMatch(instructions, /lean_diagnostics|lean_verify/u);
          assert.equal(client.getServerCapabilities()?.tools, undefined);
        }
        const { resources } = await client.listResources();
        assert.equal(
          resources.some(({ uri }) => uri === "ui://lean-plugin/verification"),
          process.platform === "linux" || process.platform === "darwin"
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
        const bundledSkills = await readdir(path.join(bundled, "skills"));
        assert.deepEqual(bundledSkills.toSorted(), skillNames);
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
            assert.equal(
              document.text,
              await readFile(
                path.join(bundled, "skills", name, "SKILL.md"),
                "utf-8"
              )
            );
          })
        );
        assert.deepEqual(await client.ping(), {});
      }
    );
  }
);
