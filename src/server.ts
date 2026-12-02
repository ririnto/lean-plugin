#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { constants } from "node:os";

import { McpServer } from "@modelcontextprotocol/server";
import {
  serveStdio,
  StdioServerTransport
} from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

import { registerLeanTools } from "./mcp-tools.ts";
import { runLean } from "./verifier.js";

const metadata: unknown = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf-8")
);
const { version } = z.object({ version: z.string() }).parse(metadata);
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
    return await pending;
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
  registerLeanTools(server, runCheck);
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
