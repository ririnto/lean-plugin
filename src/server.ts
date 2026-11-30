#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { constants } from "node:os";

import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  serveStdio,
  StdioServerTransport
} from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

import { runLean } from "./verifier.js";

const metadata: unknown = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf-8")
);
const { version } = z.object({ version: z.string() }).parse(metadata);
const verificationResourceUri = "ui://lean-plugin/verification";
const verificationMimeType = "text/html;profile=mcp-app";
const resultSchema = z.object({
  status: z.enum(["failed", "invalid_input", "passed", "unavailable"]),
  output: z.string()
});
const toolResult = (result: z.infer<typeof resultSchema>): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(result) }],
  structuredContent: result,
  isError: result.status !== "passed"
});

const shutdown = new AbortController();
const activeChecks = new Set<ReturnType<typeof runLean>>();
const runCheck = async (
  operation: Parameters<typeof runLean>[0],
  signal: AbortSignal
) => {
  const pending = runLean(
    operation,
    AbortSignal.any([signal, shutdown.signal])
  );
  activeChecks.add(pending);
  try {
    return toolResult(await pending);
  } finally {
    activeChecks.delete(pending);
  }
};

const transport = new StdioServerTransport();
const stopping = Promise.withResolvers<NodeJS.Signals | null>();
const onInputEnd = () => {
  stopping.resolve(null);
};
process.stdin.once("end", onInputEnd);
process.stdin.once("close", onInputEnd);
process.on("SIGHUP", stopping.resolve);
process.on("SIGINT", stopping.resolve);
process.on("SIGTERM", stopping.resolve);

const createServer = () => {
  const server = new McpServer({ name: "lean-plugin", version });

  server.registerResource(
    "lean-verification",
    verificationResourceUri,
    {
      title: "Lean verification",
      mimeType: verificationMimeType
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: verificationMimeType,
          text: await readFile(
            new URL("../assets/verification.html", import.meta.url),
            "utf-8"
          )
        }
      ]
    })
  );

  server.registerTool(
    "lean_open_verification",
    {
      title: "Lean verification",
      description:
        "Open a per-thread report for manually running Lean package verification.",
      inputSchema: z.object({}),
      _meta: {
        ui: {
          resourceUri: verificationResourceUri,
          visibility: ["app"]
        },
        "openai/ui": {
          entrypoints: [{ type: "thread" }]
        }
      }
    },
    () => ({
      content: [
        {
          type: "text",
          text: "Lean verification report opened. Select Verify in the app to run the sandboxed package check."
        }
      ]
    })
  );

  server.registerTool(
    "lean_diagnostics",
    {
      description:
        "Elaborate one project-relative Lean source file in the approved Lake workspace. A successful result is not proof verification. The Lake diagnostics phase has a fixed 120-second limit. Set the client timeout to also cover workspace copying and the Lean version probe.",
      inputSchema: z.object({ file: z.string().min(1) }),
      outputSchema: resultSchema
    },
    async ({ file }, { mcpReq }) =>
      await runCheck({ kind: "diagnostics", file }, mcpReq.signal)
  );

  server.registerTool(
    "lean_verify",
    {
      description:
        "Check the approved Lake package's default targets and report the results of sandboxed kernel replay and standard-axiom checks. The Lake check phase defaults to 240 seconds and can be set to 240–600 seconds at server startup with LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS. Set the client timeout above the selected limit plus 25 seconds for sandbox probes, and allow additional time for workspace copying.",
      inputSchema: z.object({}),
      outputSchema: resultSchema
    },
    async (_, { mcpReq }) => await runCheck({ kind: "verify" }, mcpReq.signal)
  );

  return server;
};
serveStdio(createServer, { transport });

try {
  const signal = await stopping.promise;
  shutdown.abort();
  if (signal !== null) {
    process.exitCode = 128 + constants.signals[signal];
  }
  try {
    await transport.close();
  } finally {
    await Promise.allSettled(activeChecks);
  }
} finally {
  process.stdin.off("end", onInputEnd);
  process.stdin.off("close", onInputEnd);
  process.off("SIGHUP", stopping.resolve);
  process.off("SIGINT", stopping.resolve);
  process.off("SIGTERM", stopping.resolve);
}
