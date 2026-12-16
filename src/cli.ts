#!/usr/bin/env node
import { constants } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const usage = (command: string) => `${command} [options] [file.lean]
${command} lake [args...]
${command} verify [--project <absolute Lake root>]
${command} diagnostics <relative .lean file> [--project <absolute Lake root>]

Only verify and diagnostics run in an isolated project copy.
Lean and Lake run with your permissions.`;

const main = async (command: string, signal: AbortSignal) => {
  const [kind, ...args] = process.argv.slice(2);
  if (kind === "--help" || kind === "-h") {
    console.log(usage(command));
    return;
  }
  if (kind !== "verify" && kind !== "diagnostics") {
    const { loadRuntime } = await import("./lean-runtime.ts");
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
    const executable = kind === "lake" ? runtime.lake : runtime.lean;
    process.execve(
      executable,
      [executable, ...(kind === "lake" ? args : process.argv.slice(2))],
      { ...env, ...runtime.env }
    );
    return;
  }
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      help: { type: "boolean", short: "h" }
    }
  });
  if (values.help === true) {
    console.log(usage(command));
    return;
  }
  if (values.project !== undefined) {
    process.env.LEAN_PLUGIN_PROJECT ??= values.project;
  }
  if (positionals.length !== (kind === "verify" ? 0 : 1)) {
    console.error(usage(command));
    process.exitCode = 2;
    return;
  }
  const { installedRuntime } = await import("./installed-runtime.ts");
  await using runtime = installedRuntime(signal);
  const { runLean } = await import("./verifier.ts");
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
};

export const runCli = async (command: string) => {
  const shutdown = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    process.exitCode = 128 + constants.signals[signal];
    shutdown.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);

  try {
    await main(command, shutdown.signal);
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

if (import.meta.main) {
  await runCli("lean-cli");
}
