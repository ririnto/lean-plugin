#!/usr/bin/env node
import { constants } from "node:os";
import { parseArgs } from "node:util";

import { installedRuntime } from "./installed-runtime.ts";

const usage = `lean-plugin verify [--project <absolute Lake root>]
lean-plugin diagnostics <relative .lean file> [--project <absolute Lake root>]`;

const main = async () => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" }
    }
  });
  if (values.help === true) {
    console.log(usage);
    return;
  }
  if (values.project !== undefined) {
    process.env.LEAN_PLUGIN_PROJECT ??= values.project;
  }
  const { packageInfo } = await import("./lean-runtime.ts");
  if (values.version === true) {
    console.log(packageInfo.version);
    return;
  }
  const [kind, file] = positionals;
  if (!(
    (kind === "verify" && positionals.length === 1) ||
    (kind === "diagnostics" && positionals.length === 2)
  )) {
    console.error(usage);
    process.exitCode = 2;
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
    await using runtime = installedRuntime(shutdown.signal);
    const { runLean } = await import("./verifier.ts");
    const result = await runLean(
      kind === "verify"
        ? { kind, project: values.project }
        : { kind, file, project: values.project },
      shutdown.signal,
      runtime
    );
    console.log(JSON.stringify(result));
    process.exitCode = {
      passed: 0,
      failed: 1,
      invalid_input: 2,
      unavailable: 3
    }[result.status];
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
  }
};

try {
  await main();
} catch (error) {
  if (process.exitCode === undefined) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
