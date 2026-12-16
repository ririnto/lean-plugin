import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

import { z } from "zod/v4";

import { finishAll, installPackage } from "./support/install.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { writeToolchain } from "./support/staging.ts";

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
  const calls = [
    { params: { name: "lean_diagnostics" }, outcome: "tool-error" },
    {
      params: { name: "lean_diagnostics", arguments: { file: "" } },
      outcome: "tool-error"
    },
    {
      params: { name: "lean_diagnostics", arguments: { file: 42 } },
      outcome: "tool-error"
    },
    {
      params: { name: "lean_verify", arguments: { file: "NotATarget.lean" } },
      outcome: "unexpected-key"
    },
    {
      params: {
        name: "lean_diagnostics",
        arguments: { file: "Fixture.lean", project: 42 }
      },
      outcome: "unexpected-key"
    },
    {
      params: {
        name: "lean_open_verification",
        arguments: { file: "Fixture.lean" }
      },
      outcome: "unexpected-key"
    },
    { params: { name: "lean_verify", arguments: "" }, outcome: "rpc-error" },
    { params: { name: "lean_verify", arguments: 42 }, outcome: "rpc-error" },
    { params: { name: "unknown_tool", arguments: {} }, outcome: "rpc-error" }
  ] as const;
  await Array.fromAsync(calls, async ({ params, outcome }) => {
    const reply = await request("tools/call", params);
    if (outcome === "rpc-error") {
      assert.equal(reply.error?.code, -32_602);
      assert.equal(reply.result, undefined);
    } else {
      assert.equal(reply.error, undefined);
      assert.match(
        toolError.parse(reply.result).content[0].text,
        outcome === "tool-error"
          ? /Input validation error: .*lean_diagnostics: file:/u
          : /Input validation error:/u
      );
    }
  });
};

const verifyWithoutArguments = async (request: Request) => {
  const list = await request("tools/list", {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2025-11-25",
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": {
        name: "lean-plugin-protocol-test",
        version: "0.0.0"
      }
    }
  });
  assert.equal(list.error, undefined);
  const { tools } = z
    .object({ tools: z.array(z.object({ name: z.string() })) })
    .parse(list.result);
  assert.ok(tools.some(({ name }) => name === "lean_diagnostics"));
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

await test(
  "the installed stdio server rejects malformed tool calls",
  {
    timeout: 60_000,
    skip:
      !["darwin", "linux"].includes(process.platform) &&
      "This server provides resources only."
  },
  async (context) => {
    await using directory = await mkdtempDisposable(
      path.join(tmpdir(), "lean-plugin-protocol-")
    );
    const consumer = directory.path;
    const executable = await installPackage(consumer);
    const project = path.join(consumer, "project");
    const toolchain = path.join(consumer, "toolchain");
    await finishAll([
      mkdir(project),
      writeToolchain(toolchain, "#!/bin/sh\nexit 66\n", "#!/bin/sh\nexit 65\n")
    ]);
    await writeFile(path.join(project, "lakefile.toml"), 'name = "Fixture"\n');
    const environment = {
      LEAN_PLUGIN_PROJECT: project,
      LEAN_SYSROOT: toolchain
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
    assert.deepEqual(
      [...trace.matchAll(/^\[lean-plugin\] (?<phase>.+) started /gmu)].map(
        (match) => match.groups?.phase
      ),
      ["lean version"]
    );
    await context.test(
      "reports the Lean version probe exit code",
      {
        skip:
          (process.env.LEAN_SYSROOT ?? "") === ""
            ? "Lean checks require LEAN_SYSROOT."
            : process.platform === "linux" && sandboxSkip()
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
