import { constants } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { readLakeCheckSeconds } from "../../../packages/verification/src/lake-check-timeout.ts";

const usage = {
  verify: "lean-verify [--project <absolute Lake root>]",
  diagnostics:
    "lean-diagnostics <relative .lean file> [--project <absolute Lake root>]"
};

const invalidInvocation = (output: string) => {
  console.log(JSON.stringify({ status: "invalid_input", output }));
  process.exitCode = 2;
};

const withShutdown = async (run: (signal: AbortSignal) => Promise<void>) => {
  const shutdown = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    process.exitCode = 128 + constants.signals[signal];
    shutdown.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);

  try {
    await run(shutdown.signal);
  } catch (error) {
    if (!shutdown.signal.aborted) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
  }
};

export const runNative = async (command: "lean" | "lake" | "leanchecker") => {
  await withShutdown(async (signal) => {
    const { loadRuntime } =
      await import("../../../packages/verification/src/lean-runtime.ts");
    const { openRuntime } = await loadRuntime();
    await using runtime = await openRuntime({ cache: true, signal });
    signal.throwIfAborted();
    if (runtime.sysroot.includes(path.delimiter) || !process.execve) {
      throw new Error("Cannot run the bundled toolchain from this cache.");
    }
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          ![
            "LEAN",
            "LAKE",
            "LEAN_PATH",
            "LEAN_SRC_PATH",
            "LAKE_HOME",
            "LEAN_AR",
            "LEAN_CC",
            "LEAN_GITHASH"
          ].includes(key)
      )
    );
    const executable = path.join(runtime.sysroot, "bin", command);
    process.execve(executable, [executable, ...process.argv.slice(2)], {
      ...env,
      ...runtime.env
    });
  });
};

export const runCheck = async (kind: keyof typeof usage) => {
  await withShutdown(async (signal) => {
    let args;
    try {
      args = parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        options: {
          project: { type: "string" },
          help: { type: "boolean", short: "h" }
        }
      });
    } catch (error) {
      invalidInvocation(error instanceof Error ? error.message : String(error));
      return;
    }
    const { positionals, values } = args;
    if (values.help === true) {
      console.log(usage[kind]);
      return;
    }
    if (values.project !== undefined) {
      process.env.LEAN_PLUGIN_PROJECT ??= values.project;
    }
    if (positionals.length !== (kind === "verify" ? 0 : 1)) {
      invalidInvocation(usage[kind]);
      return;
    }
    try {
      readLakeCheckSeconds();
    } catch (error) {
      invalidInvocation(error instanceof Error ? error.message : String(error));
      return;
    }
    const { installedRuntime } =
      await import("../../../packages/verification/src/installed-runtime.ts");
    await using runtime = installedRuntime(signal);
    const { runLean } =
      await import("../../../packages/verification/src/verifier.ts");
    const result = await runLean(
      kind === "verify"
        ? { kind, project: values.project }
        : { kind, file: positionals[0], project: values.project },
      signal,
      runtime
    );
    signal.throwIfAborted();
    console.log(JSON.stringify(result));
    process.exitCode = {
      passed: 0,
      failed: 1,
      invalid_input: 2,
      unavailable: 3
    }[result.status];
  });
};
