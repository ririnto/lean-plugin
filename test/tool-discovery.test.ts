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
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod/v4";

const repo = fileURLToPath(new URL("..", import.meta.url));

const discoverTools = async () => {
  const consumer = await mkdtemp(path.join(tmpdir(), "lean-plugin-discovery-"));
  try {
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
      const { tools: discovered } = await client.listTools();
      return discovered;
    } finally {
      await client.close();
    }
  } finally {
    await rm(consumer, { recursive: true, force: true });
  }
};

let tools: Awaited<ReturnType<typeof discoverTools>> = [];

before(
  async () => {
    tools = await discoverTools();
  },
  { timeout: 60_000 }
);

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
