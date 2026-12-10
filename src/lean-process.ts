import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { createWriteStream } from "node:fs";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { createOutputCapture } from "./verification-output.ts";

interface CommandResult {
  readonly code: number | null;
  readonly missingExecutable: boolean;
  readonly sandboxStartupFailed: boolean;
  readonly sandboxStartupNotice: string | null;
  readonly timeoutNotice: string | null;
  readonly output: string;
}

const defaultLakeCheckSeconds = 240;
const maxLakeCheckSeconds = 600;
const lakeCheckSetting = process.env.LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS;
const lakeCheckSeconds = Number(lakeCheckSetting ?? defaultLakeCheckSeconds);

if (
  lakeCheckSetting !== undefined &&
  (!/^\d{3}$/u.test(lakeCheckSetting) ||
    lakeCheckSeconds < defaultLakeCheckSeconds ||
    lakeCheckSeconds > maxLakeCheckSeconds)
) {
  throw new Error(
    `LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS must be a whole number of seconds from ${defaultLakeCheckSeconds} to ${maxLakeCheckSeconds}.`
  );
}

export const lakeCheckTimeout = lakeCheckSeconds * 1000;

const phaseTimeout = {
  "lean version": 5000,
  "bubblewrap lookup": 5000,
  "nested bubblewrap": 15_000,
  "lake diagnostics": 120_000,
  "lake check": lakeCheckTimeout
} as const;

export type Phase = keyof typeof phaseTimeout;

const tracePhase = (message: string) => {
  if (process.env.LEAN_PLUGIN_TRACE === "1") {
    process.stderr.write(`[lean-plugin] ${message}\n`);
  }
};

const collectStdout = (
  stdout: Readable | null,
  exportFile: string | undefined,
  collect: (chunk: Buffer) => void
) => {
  if (stdout === null || exportFile === undefined) {
    stdout?.on("data", collect);
    return () => Promise.resolve();
  }
  const copied = pipeline(
    stdout,
    createWriteStream(exportFile, { flags: "wx", mode: 0o600 })
  ).then(
    () => ({ kind: "written" }) as const,
    (error: unknown) => ({ kind: "failed", error }) as const
  );
  return async (interrupted: boolean) => {
    const result = await copied;
    if (!interrupted && result.kind === "failed") {
      throw result.error;
    }
  };
};

export const runPhase = async (
  {
    phase,
    executable,
    args,
    outputSuffix = "",
    sandboxStatus,
    cwd,
    env = {},
    exportFile,
    deadline
  }: {
    phase: Phase;
    executable: string;
    args: readonly string[];
    outputSuffix?: string;
    sandboxStatus?: "bubblewrap" | "macOS";
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    exportFile?: string;
    deadline?: number;
  },
  {
    signal,
    clock
  }: {
    signal: AbortSignal;
    clock: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
  }
): Promise<CommandResult> => {
  signal.throwIfAborted();
  const started = performance.now();
  tracePhase(`${phase} started (limit ${phaseTimeout[phase]} ms)`);
  const child = spawn(executable, args, {
    detached: true,
    env,
    cwd,
    stdio: [
      "ignore",
      "pipe",
      "pipe",
      sandboxStatus === undefined ? "ignore" : "pipe"
    ]
  });
  const capture = createOutputCapture({
    collectDiagnostics: ["lake check", "lake diagnostics"].includes(phase),
    outputSuffix
  });
  const status = Buffer.alloc(1024);
  let statusLength = 0;
  const finishStdout = collectStdout(child.stdout, exportFile, capture.stdout);
  child.stderr?.on("data", capture.stderr);
  child.stdio[3]?.on("data", (chunk: Buffer) => {
    statusLength += chunk.copy(status, statusLength);
  });
  const stopGroup = () => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (
          !(error instanceof Error && "code" in error && error.code === "ESRCH")
        ) {
          child.kill("SIGKILL");
        }
      }
    }
  };
  // Unlike a PID namespace, a Darwin process group outlives its leader.
  if (process.platform === "darwin") {
    child.once("exit", stopGroup);
  }
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) {
      stopGroup();
    }
    if (process.platform === "darwin") {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  };
  let childFailed = false;
  let missingExecutable = false;
  const onError = (error: Error) => {
    childFailed = true;
    missingExecutable = "code" in error && error.code === "ENOENT";
  };
  child.on("error", onError);
  const closed = Promise.withResolvers<number | null>();
  child.once("close", closed.resolve);
  using cancellation = addAbortListener(signal, stop);
  let timedOut = false;
  const timeout = clock.setTimeout(
    () => {
      timedOut = true;
      stop();
    },
    deadline === undefined
      ? phaseTimeout[phase]
      : Math.max(0, deadline - performance.now())
  );
  let code: number | null = null;
  try {
    code = await closed.promise;
    await finishStdout(timedOut || signal.aborted);
  } finally {
    clock.clearTimeout(timeout);
    child.off("error", onError);
  }
  signal.throwIfAborted();
  const resultCode = timedOut || childFailed ? null : code;
  const timeoutNotice = timedOut
    ? `${phase} timed out after ${phaseTimeout[phase] / 1000} seconds.${
        phase === "lake check"
          ? ` Set LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS to a whole number from ${defaultLakeCheckSeconds} to ${maxLakeCheckSeconds} seconds to change this limit.`
          : ""
      }`
    : null;
  const { output, stderr } = capture.finish(
    resultCode === null
      ? {
          kind: "interrupted",
          notice:
            timeoutNotice ?? `${phase} could not start or was interrupted.`
        }
      : { kind: "exited", code: resultCode }
  );
  const elapsed = Math.round(performance.now() - started);
  tracePhase(
    resultCode === null
      ? `${phase} did not complete (${elapsed} ms)`
      : `${phase} exited ${resultCode} (${elapsed} ms)`
  );
  const sandboxStartupFailed = [
    sandboxStatus !== undefined,
    resultCode !== null,
    resultCode !== 0,
    !status
      .toString("utf-8", 0, statusLength)
      .split("\n")
      .some(
        (line) =>
          /^\{\s*"exit-code":\s*(?<reported>\d+)\s*\}$/u.exec(line)?.groups
            ?.reported === String(resultCode)
      )
  ].every(Boolean);
  return {
    code: resultCode,
    missingExecutable: !timedOut && missingExecutable,
    sandboxStartupFailed,
    sandboxStartupNotice: [
      phase === "lean version",
      sandboxStartupFailed
    ].every(Boolean)
      ? `${sandboxStatus === "macOS" ? "The macOS sandbox could not start Lean." : "Bubblewrap could not start the Linux sandbox."}\n${stderr.split("\n", 1).join("")}`.trimEnd()
      : null,
    timeoutNotice,
    output
  };
};
