#!/usr/bin/env node
import { constants } from "node:os";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import { McpServer } from "@modelcontextprotocol/server";
import {
  serveStdio,
  StdioServerTransport
} from "@modelcontextprotocol/server/stdio";

import { installedRuntime } from "../../../packages/verification/src/installed-runtime.ts";
import { packageInfo } from "../../../packages/verification/src/lean-runtime.ts";
import { runLean } from "../../../packages/verification/src/verifier.ts";
import type { Check } from "../../../packages/verification/src/verifier.ts";
import { registerLeanTools, serverInstructions } from "./mcp-tools.ts";

const onDisconnect = () => {
  process.stdin.push(null);
};

const drainStdio = async (stdio: ReturnType<typeof serveStdio>) => {
  const timer = new AbortController();
  try {
    const flushed = stdio.close().then(async () => {
      try {
        process.stdout.end();
        await finished(process.stdout, {
          cleanup: true,
          readable: false,
          signal: timer.signal
        });
        return true;
      } catch {
        return false;
      }
    });
    return await Promise.race([
      flushed,
      delay(1000, false, { signal: timer.signal })
    ]);
  } finally {
    timer.abort();
  }
};

const serve = async () => {
  const { name, version } = await packageInfo();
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

  const transport = new StdioServerTransport();
  const stopping = Promise.withResolvers<NodeJS.Signals | null>();
  const onInputEnd = () => {
    stopping.resolve(null);
  };
  process.stdin.once("end", onInputEnd);
  process.stdin.once("close", onInputEnd);
  process.once("disconnect", onDisconnect);
  if (Object.hasOwn(process, "connected") && !process.connected) {
    onDisconnect();
  }
  process.on("SIGHUP", stopping.resolve);
  process.on("SIGINT", stopping.resolve);
  process.on("SIGTERM", stopping.resolve);

  const stdio = serveStdio(
    () => {
      const server = new McpServer(
        { name, version },
        { instructions: serverInstructions }
      );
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
      const drained = await drainStdio(stdio);
      if (!drained) {
        await transport.close();
      }
      return drained;
    } finally {
      await Promise.allSettled(activeChecks);
    }
  } finally {
    process.stdin.off("end", onInputEnd);
    process.stdin.off("close", onInputEnd);
    process.off("disconnect", onDisconnect);
    process.off("SIGHUP", stopping.resolve);
    process.off("SIGINT", stopping.resolve);
    process.off("SIGTERM", stopping.resolve);
  }
};

if (!(await serve())) {
  process.exit();
}
