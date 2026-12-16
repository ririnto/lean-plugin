import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";

import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  deserializeMessage,
  isCallToolResult,
  isSpecType,
  PROTOCOL_VERSION_META_KEY,
  serializeMessage,
  SERVER_INFO_META_KEY,
  SUBSCRIPTION_ID_META_KEY
} from "@modelcontextprotocol/client";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { z } from "zod/v4";

import metadata from "../apps/mcp/package.json" with { type: "json" };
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

interface Stdio {
  send: (method: string, params: Record<string, unknown>) => number;
  read: () => Promise<JSONRPCMessage | null>;
  terminate: () => void;
}

const withServer = async (
  executable: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  run: (request: Request, stdio: Stdio) => Promise<void>,
  {
    mode = "legacy",
    preload
  }: { mode?: "legacy" | "modern"; preload?: string } = {}
) => {
  const args =
    preload === undefined ? [executable] : ["--import", preload, executable];
  const server = spawn(process.execPath, args, {
    env: { ...env, LEAN_PLUGIN_TRACE: "1" },
    killSignal: "SIGKILL",
    signal
  });
  const closed = Promise.allSettled([once(server, "close")]);
  const reader = createInterface({ input: server.stdout });
  const lines = reader[Symbol.asyncIterator]();
  let trace = "";
  server.stderr.on("data", (chunk: Buffer) => {
    trace += chunk.toString();
  });
  let id = 0;
  const send: Stdio["send"] = (method, params) => {
    id += 1;
    server.stdin.write(
      serializeMessage({ jsonrpc: "2.0", id, method, params })
    );
    return id;
  };
  const read = async () => {
    const line = await lines.next();
    return line.done === true ? null : deserializeMessage(line.value);
  };
  const request: Request = async (method, params) => {
    const requestId = send(method, params);
    const reply = response.parse(await read());
    assert.equal(reply.id, requestId);
    return reply;
  };
  let expectedExitCode = 0;
  const terminate = () => {
    assert.ok(server.kill("SIGTERM"));
    expectedExitCode = 128 + constants.signals.SIGTERM;
  };
  try {
    if (mode === "legacy") {
      const initialized = await request("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "lean-plugin-protocol-test", version: "0.0.0" }
      });
      assert.equal(initialized.error, undefined);
      server.stdin.write(
        serializeMessage({
          jsonrpc: "2.0",
          method: "notifications/initialized"
        })
      );
    }
    await run(request, { send, read, terminate });
  } finally {
    server.stdin.end();
    reader.close();
    const [exit] = await closed;
    assert.ok(exit.status === "fulfilled", trace);
    assert.deepEqual(exit.value, [expectedExitCode, null], trace);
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

const modernVersion = "2026-07-28";
const modernEnvelope = {
  [PROTOCOL_VERSION_META_KEY]: modernVersion,
  [CLIENT_CAPABILITIES_META_KEY]: {},
  [CLIENT_INFO_META_KEY]: {
    name: "lean-plugin-protocol-test",
    version: "0.0.0"
  }
};
const complete = z.object({
  resultType: z.literal("complete"),
  _meta: z.object({
    [SERVER_INFO_META_KEY]: z.object({
      name: z.literal(metadata.name),
      version: z.literal(metadata.version)
    })
  })
});

const listen = async ({ send, read }: Pick<Stdio, "send" | "read">) => {
  const id = send("subscriptions/listen", {
    _meta: modernEnvelope,
    notifications: { toolsListChanged: true }
  });
  assert.deepEqual(await read(), {
    jsonrpc: "2.0",
    method: "notifications/subscriptions/acknowledged",
    params: {
      _meta: { [SUBSCRIPTION_ID_META_KEY]: id },
      notifications: { toolsListChanged: true }
    }
  });
  return id;
};

const verifyModern = async (
  request: Request,
  { send, read, terminate }: Stdio
) => {
  const unsupported = await request("tools/list", {
    _meta: { ...modernEnvelope, [PROTOCOL_VERSION_META_KEY]: "2099-01-01" }
  });
  assert.equal(unsupported.error?.code, -32_022);
  const modern: Request = async (method, params) => {
    const reply = await request(method, { ...params, _meta: modernEnvelope });
    assert.equal(reply.error, undefined);
    complete.parse(reply.result);
    return reply;
  };
  const discovered = await modern("server/discover", {});
  assert.ok(isSpecType.DiscoverResult(discovered.result));
  assert.ok(discovered.result.supportedVersions.includes(modernVersion));

  const listed = await modern("tools/list", {});
  assert.ok(isSpecType.ListToolsResult(listed.result));
  assert.deepEqual(listed.result.tools.map(({ name }) => name).toSorted(), [
    "lean_diagnostics",
    "lean_open_verification",
    "lean_verify"
  ]);
  const missing = await request("tools/list", {});
  assert.equal(missing.error?.code, -32_602);
  const malformed = await request("tools/list", {
    _meta: { ...modernEnvelope, [PROTOCOL_VERSION_META_KEY]: 42 }
  });
  assert.equal(malformed.error?.code, -32_602);

  const diagnostics = await modern("tools/call", {
    name: "lean_diagnostics",
    arguments: { file: "../Outside.lean" }
  });
  assert.ok(isCallToolResult(diagnostics.result));
  assert.equal(diagnostics.result.isError, true);
  assert.equal(
    z.object({ status: z.string() }).parse(diagnostics.result.structuredContent)
      .status,
    "invalid_input"
  );

  const verification = await modern("tools/call", { name: "lean_verify" });
  const unavailable = toolError.parse(verification.result);
  assert.ok(isCallToolResult(verification.result));
  const structured = verification.result.structuredContent;
  assert.equal(
    z.object({ status: z.string() }).parse(structured).status,
    "unavailable"
  );
  assert.deepEqual(JSON.parse(unavailable.content[0].text), structured);

  const opened = await modern("tools/call", { name: "lean_open_verification" });
  assert.ok(isCallToolResult(opened.result));
  assert.deepEqual(opened.result.structuredContent, {});
  const uri = "ui://lean-plugin/verification";
  const resource = await modern("resources/read", { uri });
  assert.ok(isSpecType.ReadResourceResult(resource.result));
  const [report] = resource.result.contents;
  assert.equal(report.uri, uri);
  assert.equal(report.mimeType, "text/html;profile=mcp-app");
  assert.match(
    z.object({ text: z.string() }).parse(report).text,
    /<title>Lean verification<\/title>/u
  );

  const id = await listen({ send, read });
  terminate();
  const closed = await read();
  assert.ok(
    closed,
    "The installed server closed stdout before completing the subscription."
  );
  const reply = response.parse(closed);
  assert.equal(reply.id, id);
  complete.parse(reply.result);
  assert.ok(isSpecType.SubscriptionsListenResult(reply.result));
  assert.equal(reply.result._meta[SUBSCRIPTION_ID_META_KEY], id);
  assert.equal(await read(), null);
};

const blockSubscriptionWrite = async (
  directory: string,
  stage: "completion" | "flush"
) => {
  const preload = path.join(directory, `block-subscription-${stage}.mjs`);
  await writeFile(
    preload,
    `const write = process.stdout.write.bind(process.stdout);
const end = process.stdout.end.bind(process.stdout);
let completionQueued = false;
process.stdout.write = (chunk, ...args) => {
  if (typeof chunk === "string" && chunk !== "" && JSON.parse(chunk).result?._meta?.[${JSON.stringify(SUBSCRIPTION_ID_META_KEY)}] !== undefined) {
    if (${JSON.stringify(stage)} === "completion") {
      process.stderr.write("Blocked subscription completion fixture.\\n");
      return false;
    }
    completionQueued = true;
    return true;
  }
  return write(chunk, ...args);
};
process.stdout.end = function (...args) {
  if (completionQueued) {
    process.stderr.write("Blocked subscription flush fixture.\\n");
    setInterval(() => {}, 1000);
    return this;
  }
  return end(...args);
};
`
  );
  return preload;
};

await test(
  "the installed stdio server serves legacy and modern requests",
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
    await context.test(
      "completes a modern subscription on server shutdown",
      async (modern) => {
        await withServer(executable, {}, modern.signal, verifyModern, {
          mode: "modern"
        });
      }
    );
    await Array.fromAsync(["completion", "flush"] as const, async (stage) => {
      await context.test(
        `exits when the subscription ${stage} stalls`,
        { timeout: 5000 },
        async (modern) => {
          const preload = await blockSubscriptionWrite(consumer, stage);
          const output = await withServer(
            executable,
            {},
            modern.signal,
            async (request, stdio) => {
              const listed = await request("tools/list", {
                _meta: modernEnvelope
              });
              complete.parse(listed.result);
              await listen(stdio);
              stdio.terminate();
              assert.equal(await stdio.read(), null);
            },
            { mode: "modern", preload }
          );
          assert.ok(
            output.includes(`Blocked subscription ${stage} fixture.\n`),
            output
          );
        }
      );
    });
  }
);
