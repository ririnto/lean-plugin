import { spawn } from "node:child_process";
import { constants } from "node:os";

import { openRuntime } from "./runtime.ts";

export const runNative = async (command: "lean" | "lake") => {
  const shutdown = new AbortController();
  let pid: number | undefined;
  const forward = (signal: NodeJS.Signals) => {
    process.exitCode = 128 + constants.signals[signal];
    shutdown.abort();
    if (pid !== undefined) {
      try {
        process.kill(-pid, signal);
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "ESRCH"
        )) {
          throw error;
        }
      }
    }
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);
  try {
    await using runtime = await openRuntime({
      cache: true,
      signal: shutdown.signal
    });
    shutdown.signal.throwIfAborted();
    const child = spawn(runtime[command], process.argv.slice(2), {
      detached: true,
      stdio: "inherit",
      env: { ...process.env, ...runtime.env }
    });
    ({ pid } = child);
    const closed = Promise.withResolvers<true>();
    child.once("error", closed.reject);
    child.once("close", (code, signal) => {
      pid = undefined;
      process.exitCode ??=
        code ?? (signal === null ? 1 : 128 + constants.signals[signal]);
      closed.resolve(true);
    });
    await closed.promise;
  } catch (error) {
    if (!shutdown.signal.aborted) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
    process.off("SIGHUP", forward);
  }
};
