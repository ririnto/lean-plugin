import assert from "node:assert/strict";
import type { ChildProcessByStdio } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport
} from "@modelcontextprotocol/client/stdio";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";

export const withInstalledClient = async (
  options: {
    name: string;
    transport: ConstructorParameters<typeof StdioClientTransport>[0];
  },
  use: (client: Client) => Promise<void>
) => {
  const client = new Client({ name: options.name, version: "0.0.0" });
  try {
    await client.connect(new StdioClientTransport(options.transport));
    await use(client);
  } finally {
    await client.close();
  }
};

export const checkTool = async (
  client: Client,
  file?: string,
  timeout = 300_000
) => {
  const { content, isError, structuredContent } = await client.callTool(
    file === undefined
      ? { name: "lean_verify", arguments: {} }
      : { name: "lean_diagnostics", arguments: { file } },
    { timeout }
  );
  const result = z
    .looseObject({ status: z.string(), output: z.string() })
    .parse(structuredContent);
  assert.deepEqual(content, [
    { type: "text", text: JSON.stringify(structuredContent) }
  ]);
  assert.equal(isError, result.status !== "passed");
  return result;
};

const waitForEvent = async (event: Promise<true>, until: number) => {
  const timer = new AbortController();
  try {
    return await Promise.race([
      event,
      delay(Math.max(0, until - performance.now()), false, {
        signal: timer.signal
      })
    ]);
  } finally {
    timer.abort();
  }
};

export const connectSpawnedClient = async (
  cleanup: AsyncDisposableStack,
  child: ChildProcessByStdio<Writable, Readable, Readable | null>,
  {
    name,
    version = "1.0.0",
    deadline = Infinity,
    waitFor = "exit",
    cleanExit = false,
    shutdownGrace = 5000,
    killWait = 5000,
    onStderr
  }: {
    name: string;
    version?: string;
    deadline?: number;
    waitFor?: "exit" | "close" | "exit-and-close";
    cleanExit?: boolean;
    shutdownGrace?: number;
    killWait?: number;
    onStderr?: (chunk: Buffer) => void;
  }
) => {
  const exit = Promise.withResolvers<true>();
  const close = Promise.withResolvers<true>();
  const onExit = () => {
    exit.resolve(true);
  };
  const onClose = () => {
    close.resolve(true);
  };
  const errors: Error[] = [];
  const onError = (error: Error) => {
    errors.push(error);
  };
  const stderr: Buffer[] = [];
  const readStderr = (chunk: Buffer) => {
    if (cleanExit) {
      stderr.push(chunk);
    }
    onStderr?.(chunk);
  };
  child.once("exit", onExit);
  child.once("close", onClose);
  child.on("error", onError);
  child.stderr?.on("data", readStderr);
  cleanup.defer(async () => {
    try {
      child.stdin.end();
      const event = waitFor === "close" ? close.promise : exit.promise;
      if (
        child.pid !== undefined &&
        !(await waitForEvent(
          event,
          Math.min(deadline, performance.now() + shutdownGrace)
        ))
      ) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        assert.ok(
          await waitForEvent(
            event,
            Math.min(deadline, performance.now() + killWait)
          ),
          "The stdio child did not stop after forced cleanup."
        );
        assert.fail("The stdio child exceeded its shutdown grace period.");
      }
      if (waitFor === "exit-and-close") {
        assert.ok(
          await waitForEvent(close.promise, performance.now() + 3000),
          "The installed server stdio did not close."
        );
      }
      assert.deepEqual(errors, []);
      if (cleanExit && child.pid !== undefined) {
        assert.equal(
          child.exitCode,
          0,
          Buffer.concat(stderr).toString("utf-8")
        );
      }
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr?.destroy();
      child.off("exit", onExit);
      child.off("close", onClose);
      child.off("error", onError);
      child.stdin.removeAllListeners();
      child.stdout.removeAllListeners();
      child.stderr?.off("data", readStderr);
    }
  });
  const client = new Client({ name, version });
  cleanup.defer(async () => {
    await client.close();
  });
  await once(child, "spawn");
  await client.connect(new StdioServerTransport(child.stdout, child.stdin), {
    timeout: 5000
  });
  return {
    client,
    waitForExit: async (until: number) =>
      await waitForEvent(exit.promise, until)
  };
};

export const spawnVerifier = (
  executable: string,
  project: string,
  toolchain: string,
  {
    args = [],
    cwd,
    env
  }: { args?: string[]; cwd?: string; env?: Record<string, string> } = {}
) =>
  spawn(executable, args, {
    cwd,
    env: {
      ...getDefaultEnvironment(),
      LEAN_PLUGIN_PROJECT: project,
      LEAN_PLUGIN_TOOLCHAIN: toolchain,
      ...env
    }
  });
