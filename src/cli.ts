#!/usr/bin/env node
import { createRequire, findPackageJSON } from "node:module";
import { constants } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const usage = `lean [options] [file.lean]
lean lake [args...]
lean verify [--project <absolute Lake root>]
lean diagnostics <relative .lean file> [--project <absolute Lake root>]

Only verify and diagnostics run in an isolated project copy.
Lean and Lake run with your permissions.`;

const mcpEntry = "@lean-plugin/mcp/stdio";

const resolveIfInstalled = (resolve: () => string | undefined) => {
  try {
    return resolve() ?? null;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ERR_MODULE_NOT_FOUND" ||
        error.code === "MODULE_NOT_FOUND" ||
        error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED")
    ) {
      return null;
    }
    throw error;
  }
};

const resolveMcp = () => {
  const peer = resolveIfInstalled(() => import.meta.resolve(mcpEntry));
  if (peer !== null) {
    return peer;
  }
  const plugin = resolveIfInstalled(() =>
    findPackageJSON("lean-plugin", import.meta.url)
  );
  return plugin === null
    ? null
    : resolveIfInstalled(
        () => pathToFileURL(createRequire(plugin).resolve(mcpEntry)).href
      );
};

const disconnect = () => {
  process.stdin.push(null);
};

const runMcp = async (args: string[]) => {
  if (args.length > 0) {
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
      console.log("Usage: lean mcp\nStart the MCP server over stdio.");
    } else {
      console.error("Usage: lean mcp");
      process.exitCode = 2;
    }
    return;
  }
  const entry = resolveMcp();
  if (entry === null) {
    console.error("Install @lean-plugin/mcp or lean-plugin to use lean mcp.");
    process.exitCode = 2;
    return;
  }
  if (!Object.hasOwn(process, "connected") || process.connected) {
    process.once("disconnect", disconnect);
    try {
      await import(entry);
    } finally {
      process.off("disconnect", disconnect);
    }
  }
};

const main = async (signal: AbortSignal) => {
  const [kind, ...args] = process.argv.slice(2);
  if (kind === "--help" || kind === "-h") {
    if (resolveMcp() !== null) {
      console.log("lean mcp  Start the MCP server over stdio");
    }
    console.log(usage);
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
    console.log(usage);
    return;
  }
  if (values.project !== undefined) {
    process.env.LEAN_PLUGIN_PROJECT ??= values.project;
  }
  if (positionals.length !== (kind === "verify" ? 0 : 1)) {
    console.error(usage);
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

export const runCli = async () => {
  if (process.argv[2] === "mcp") {
    await runMcp(process.argv.slice(3));
    return;
  }
  const shutdown = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    process.exitCode = 128 + constants.signals[signal];
    shutdown.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);

  try {
    await main(shutdown.signal);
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
  await runCli();
}
