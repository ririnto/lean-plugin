#!/usr/bin/env node
import { constants } from "node:os";

import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/server";
import {
  classifyInboundRequest,
  McpServer,
  UnsupportedProtocolVersionError
} from "@modelcontextprotocol/server";
import {
  serveStdio,
  StdioServerTransport
} from "@modelcontextprotocol/server/stdio";

import { installedRuntime } from "./installed-runtime.ts";
import { packageInfo } from "./lean-runtime.ts";
import { registerLeanTools } from "./mcp-tools.ts";
import { runLean } from "./verifier.js";
import type { Check } from "./verifier.ts";

const { name, version } = packageInfo;
const shutdown = new AbortController();
await using runtime = installedRuntime(shutdown.signal);
const activeChecks = new Set<ReturnType<Check>>();
const runCheck: Check = async (operation, signal) => {
  const pending = runLean(
    operation,
    AbortSignal.any([signal, shutdown.signal]),
    runtime
  );
  activeChecks.add(pending);
  try {
    return await pending;
  } finally {
    activeChecks.delete(pending);
  }
};

class VersionedStdioTransport extends StdioServerTransport {
  era?: "modern" | "legacy";

  override async start() {
    const receive = this.onmessage;
    const supported = ["2026-07-28"];
    const reject = async (id: RequestId, requested: string) => {
      const { code, message, data } = new UnsupportedProtocolVersionError({
        supported,
        requested
      });
      try {
        await this.send({ jsonrpc: "2.0", id, error: { code, message, data } });
      } catch (error) {
        this.onerror?.(
          error instanceof Error ? error : new Error(String(error))
        );
      }
    };
    Object.assign(this, {
      onmessage: async (message: JSONRPCMessage) => {
        if (this.era !== "modern") {
          receive?.(message);
          return;
        }
        const route = classifyInboundRequest({
          httpMethod: "POST",
          body: message
        });
        if (route.kind === "modern" && route.messageKind === "request") {
          const requested = route.classification.revision;
          if (requested !== undefined && !supported.includes(requested)) {
            await reject(route.message.id, requested);
            return;
          }
        }
        receive?.(message);
      }
    });
    await super.start();
  }
}

const transport = new VersionedStdioTransport();
const stopping = Promise.withResolvers<NodeJS.Signals | null>();
const onInputEnd = () => {
  stopping.resolve(null);
};
process.stdin.once("end", onInputEnd);
process.stdin.once("close", onInputEnd);
process.on("SIGHUP", stopping.resolve);
process.on("SIGINT", stopping.resolve);
process.on("SIGTERM", stopping.resolve);

serveStdio(
  ({ era }) => {
    transport.era = era;
    const server = new McpServer({ name, version });
    registerLeanTools(server, runCheck);
    return server;
  },
  { transport }
);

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
