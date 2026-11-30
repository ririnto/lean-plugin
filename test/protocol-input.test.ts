import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { z } from "zod/v4";

const repo = fileURLToPath(new URL("..", import.meta.url));
const response = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number() }).optional()
});
const toolError = z.object({
  isError: z.literal(true),
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })])
});

type Request = (
  method: string,
  params: Record<string, unknown>
) => Promise<z.infer<typeof response>>;

const withServer = async (
  executable: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  run: (request: Request) => Promise<void>
) => {
  const server = spawn(process.execPath, [executable], {
    env: { ...env, LEAN_PLUGIN_TRACE: "1" },
    signal
  });
  const closed = once(server, "close");
  const reader = createInterface({ input: server.stdout });
  const lines = reader[Symbol.asyncIterator]();
  let trace = "";
  server.stderr.on("data", (chunk: Buffer) => {
    trace += chunk.toString();
  });
  let id = 0;
  const request: Request = async (method, params) => {
    id += 1;
    server.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
    );
    const line = await lines.next();
    assert.equal(line.done, false);
    assert.ok(typeof line.value === "string");
    const reply = response.parse(JSON.parse(line.value));
    assert.equal(reply.id, id);
    return reply;
  };
  try {
    const initialized = await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "lean-plugin-protocol-test", version: "0.0.0" }
    });
    assert.equal(initialized.error, undefined);
    server.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n'
    );
    await run(request);
  } finally {
    server.stdin.end();
    reader.close();
    await closed;
  }
  return trace;
};

const malformedCalls = async (request: Request) => {
  const diagnosticError = async (params: Record<string, unknown>) => {
    const reply = await request("tools/call", {
      name: "lean_diagnostics",
      ...params
    });
    assert.equal(reply.error, undefined);
    assert.match(
      toolError.parse(reply.result).content[0].text,
      /Input validation error: .*lean_diagnostics: file:/u
    );
  };
  const invalidRequest = async (params: Record<string, unknown>) => {
    const reply = await request("tools/call", params);
    assert.equal(reply.error?.code, -32_602);
    assert.equal(reply.result, undefined);
  };
  await diagnosticError({});
  await diagnosticError({ arguments: { file: "" } });
  await diagnosticError({ arguments: { file: 42 } });
  await invalidRequest({ name: "lean_verify", arguments: "" });
  await invalidRequest({ name: "lean_verify", arguments: 42 });
  await invalidRequest({ name: "unknown_tool", arguments: {} });
};

const verifyWithoutArguments = async (request: Request) => {
  const verification = await request("tools/call", { name: "lean_verify" });
  assert.equal(verification.error, undefined);
  assert.equal(
    z
      .object({ status: z.string() })
      .parse(JSON.parse(toolError.parse(verification.result).content[0].text))
      .status,
    "unavailable"
  );
  const ping = await request("ping", {});
  assert.equal(ping.error, undefined);
  assert.deepEqual(ping.result, {});
};

const writeStub = async (file: string, code: number) => {
  await writeFile(file, `#!/bin/sh\nexit ${code}\n`, { mode: 0o700 });
};

await test(
  "the installed stdio server rejects malformed tool calls",
  { timeout: 60_000 },
  async (context) => {
    const consumer = await mkdtemp(
      path.join(tmpdir(), "lean-plugin-protocol-")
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
    const entries = await readdir(consumer);
    const artifact = entries.find((entry) => entry.endsWith(".tgz")) ?? null;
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
    const executable = path.join(
      consumer,
      "node_modules/@ririnto/lean-plugin/dist/server.js"
    );
    const project = path.join(consumer, "project");
    const toolchain = path.join(consumer, "toolchain");
    await Promise.all([
      mkdir(project),
      mkdir(path.join(toolchain, "bin"), { recursive: true })
    ]);
    await Promise.all([
      writeStub(path.join(toolchain, "bin", "lean"), 65),
      writeStub(path.join(toolchain, "bin", "lake"), 66)
    ]);
    const environment = {
      LEAN_PLUGIN_PROJECT: project,
      LEAN_PLUGIN_TOOLCHAIN: toolchain
    };
    assert.equal(
      await withServer(executable, environment, context.signal, malformedCalls),
      ""
    );
    const trace = await withServer(
      executable,
      environment,
      context.signal,
      verifyWithoutArguments
    );
    if (process.platform === "linux") {
      assert.deepEqual(
        [...trace.matchAll(/^\[lean-plugin\] (?<phase>.+) started /gmu)].map(
          (match) => match.groups?.phase
        ),
        ["lean version"]
      );
    } else {
      assert.equal(trace, "");
    }
    await context.test(
      "reports the Lean version probe exit code",
      {
        skip:
          process.platform === "linux" &&
          (process.env.LEAN_PLUGIN_TOOLCHAIN ?? "") !== ""
            ? (() => {
                const probe = spawnSync(
                  "/usr/bin/bwrap",
                  [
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
                  ],
                  { encoding: "utf-8", timeout: 5000 }
                );
                return probe.status === 0
                  ? false
                  : `Bubblewrap cannot start: ${probe.error?.message ?? (probe.stderr.trim() || `status ${probe.status}, signal ${probe.signal}`)}`;
              })()
            : "Lean checks require Linux and LEAN_PLUGIN_TOOLCHAIN."
      },
      () => {
        assert.match(trace, /^\[lean-plugin\] lean version exited 65\b/mu);
      }
    );
    assert.equal(
      await withServer(executable, {}, context.signal, verifyWithoutArguments),
      ""
    );
  }
);
