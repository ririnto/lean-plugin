import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

const repo = fileURLToPath(new URL("..", import.meta.url));

const run = async (command: string, args: string[], cwd?: string) => {
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    killSignal: "SIGKILL"
  });
  const [stdout, stderr, closed] = await Promise.allSettled([
    text(child.stdout),
    text(child.stderr),
    once(child, "close")
  ]);
  if (closed.status === "rejected") {
    throw closed.reason instanceof Error
      ? closed.reason
      : new Error(`Could not run ${command}.`, { cause: closed.reason });
  }
  if (stdout.status !== "fulfilled" || stderr.status !== "fulfilled") {
    throw new Error(`Could not read output from ${command}.`);
  }
  if (child.exitCode !== 0) {
    throw new Error(
      stderr.value.trim() ||
        stdout.value.trim() ||
        `${command} exited with ${String(child.exitCode ?? child.signalCode)}.`
    );
  }
};

let skip: string | false = "Lean tool discovery checks require Linux.";
if (process.platform === "linux") {
  try {
    await run("/usr/bin/bwrap", [
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
      "--",
      "/usr/bin/true"
    ]);
    skip = false;
  } catch (error) {
    skip = `Bubblewrap cannot start: ${error instanceof Error ? error.message : String(error)}`;
  }
}

let tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];

before(
  async () => {
    if (skip === false) {
      await using cleanup = new AsyncDisposableStack();
      const consumer = await mkdtemp(
        path.join(tmpdir(), "lean-plugin-discovery-")
      );
      cleanup.defer(async () => {
        await rm(consumer, { recursive: true, force: true });
      });
      const source = path.join(consumer, "source");
      await mkdir(source);
      const preparationErrors: unknown[] = [];
      for (const result of await Promise.allSettled([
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
      ])) {
        if (result.status === "rejected") {
          preparationErrors.push(result.reason);
        }
      }
      if (preparationErrors.length > 0) {
        throw new AggregateError(
          preparationErrors,
          "Could not prepare the tool discovery fixture."
        );
      }
      const artifact = path.join(consumer, "lean-plugin.tgz");
      await run("pnpm", ["pack", "--out", artifact], source);
      await run(
        "npm",
        ["install", "--ignore-scripts", "--no-audit", "--no-fund", artifact],
        consumer
      );
      const child = spawn(
        process.execPath,
        [
          path.join(
            consumer,
            "node_modules/@ririnto/lean-plugin/dist/server.js"
          )
        ],
        { env: getDefaultEnvironment(), stdio: ["pipe", "pipe", "inherit"] }
      );
      const timer = new AbortController();
      const closed = Promise.allSettled([
        once(child, "close", { signal: timer.signal })
      ]);
      const waitForClose = async () =>
        await Promise.race([
          closed,
          delay(5000, null, { signal: timer.signal })
        ]);
      cleanup.defer(async () => {
        try {
          child.stdin.end();
          let outcome = await waitForClose();
          if (
            outcome === null &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            child.kill("SIGKILL");
          }
          outcome ??= await waitForClose();
          assert.ok(
            outcome !== null,
            "The installed server did not close its process and streams."
          );
          assert.equal(outcome[0]?.status, "fulfilled");
          assert.equal(
            child.exitCode,
            0,
            "The installed server did not exit cleanly."
          );
        } finally {
          timer.abort();
          child.stdin.destroy();
          child.stdout.destroy();
        }
      });
      const client = new Client({
        name: "lean-plugin-discovery-test",
        version: "0.0.0"
      });
      cleanup.defer(async () => {
        await client.close();
      });
      await once(child, "spawn");
      await client.connect(
        new StdioServerTransport(child.stdout, child.stdin),
        { timeout: 5000 }
      );
      ({ tools } = await client.listTools({}, { timeout: 5000 }));
    }
  },
  { timeout: 60_000 }
);

const findTool = (name: string) => {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `Expected to discover ${name}`);
  return tool;
};

await test("tool discovery preserves the names and schemas", { skip }, () => {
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

await test(
  "diagnostic description identifies one Lean source file",
  { skip },
  () => {
    assert.match(
      findTool("lean_diagnostics").description ?? "",
      /elaborate (?:a|one) project-relative Lean source file/iu
    );
  }
);

await test(
  "diagnostic description distinguishes proof verification",
  { skip },
  () => {
    assert.match(
      findTool("lean_diagnostics").description ?? "",
      /successful result is not proof verification/iu
    );
  }
);

await test(
  "verification description identifies the default targets",
  { skip },
  () => {
    assert.match(
      findTool("lean_verify").description ?? "",
      /default targets/iu
    );
  }
);

await test(
  "verification description reports kernel replay and standard axioms",
  { skip },
  () => {
    assert.match(
      findTool("lean_verify").description ?? "",
      /kernel replay and standard-axiom checks/iu
    );
  }
);

await test(
  "diagnostic description gives fixed timeout guidance",
  { skip },
  () => {
    const description = findTool("lean_diagnostics").description ?? "";
    assert.match(
      description,
      /lake diagnostics phase has a fixed 120-second limit/iu
    );
    assert.match(
      description,
      /client timeout to also cover workspace copying and the lean version probe/iu
    );
  }
);

await test(
  "verification description gives configurable timeout guidance",
  { skip },
  () => {
    const description = findTool("lean_verify").description ?? "";
    assert.match(
      description,
      /Lake check phase defaults to 240 seconds and can be set to 240–600 seconds at server startup with LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS/u
    );
    assert.match(
      description,
      /client timeout above the selected limit plus 25 seconds for sandbox probes, and allow additional time for workspace copying/iu
    );
  }
);
