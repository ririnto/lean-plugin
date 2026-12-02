import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { stripVTControlCharacters } from "node:util";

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

const phaseTimeout = {
  "lean version": 5000,
  "bubblewrap lookup": 5000,
  "nested bubblewrap": 15_000,
  "lake diagnostics": 120_000,
  "lake check": lakeCheckSeconds * 1000
} as const;

export type Phase = keyof typeof phaseTimeout;

const tracePhase = (message: string) => {
  if (process.env.LEAN_PLUGIN_TRACE === "1") {
    process.stderr.write(`[lean-plugin] ${message}\n`);
  }
};

const truncationNotice = "[output truncated]";
const diagnosticHeader =
  /^(?:error:|[^\r\n]+\.lean:\d+:\d+(?:[-:]\d+:\d+)?: error(?:\[[\w.]+\]|\([\w.]+\))?:)/u;

const diagnosticBudget = 48 * 1024;
const diagnosticLineBytes = 1024;
const diagnosticLines = 3;
const clippedLineNotice = Buffer.from(" [diagnostic line truncated]");

const isUtf8Continuation = (byte: number) => byte >= 0x80 && byte <= 0xbf;

const completeUtf8End = (buffer: Buffer, end: number) => {
  const earliestStart = Math.max(0, end - 4);
  let start = end - 1;
  while (start > earliestStart && isUtf8Continuation(buffer[start])) {
    start -= 1;
  }
  const lead = buffer[start];
  const bytes = end - start;
  const incomplete =
    (bytes < 4 && lead >= 0xf0 && lead <= 0xf4) ||
    (bytes < 3 && lead >= 0xe0 && lead < 0xf0) ||
    (bytes < 2 && lead >= 0xc2 && lead < 0xe0);
  return incomplete ? start : end;
};

const captureDiagnostics = (headSize: number) => {
  const retained = Buffer.alloc(diagnosticBudget);
  const line = Buffer.alloc(diagnosticLineBytes);
  const record = Buffer.alloc(
    diagnosticLines * (line.length + clippedLineNotice.length + 1)
  );
  let used = 0;
  let dropped = 0;
  let recordSize = 0;
  let recordLines = 0;
  let position = 0;
  let lineStart = 0;
  let length = 0;
  let middleEnd = Number.POSITIVE_INFINITY;
  const finishRecord = () => {
    if (recordSize > 0) {
      if (recordSize <= retained.length - used) {
        used += record.copy(retained, used, 0, recordSize);
      } else {
        dropped += 1;
      }
      recordSize = 0;
      recordLines = 0;
    }
  };
  const finishLine = () => {
    const clipped = position - lineStart > line.length;
    const end = clipped ? completeUtf8End(line, length) : length;
    const header = diagnosticHeader.test(
      stripVTControlCharacters(line.toString("utf-8", 0, end))
    );
    if (header) {
      finishRecord();
    }
    if (
      (header && position > headSize && lineStart < middleEnd) ||
      recordSize > 0
    ) {
      recordSize += line.copy(record, recordSize, 0, end);
      if (clipped) {
        recordSize += clippedLineNotice.copy(record, recordSize);
      }
      record[recordSize] = 10;
      recordSize += 1;
      recordLines += 1;
      if (recordLines === diagnosticLines) {
        finishRecord();
      }
    }
    length = 0;
    lineStart = position + 1;
  };
  const append = (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      length += chunk.copy(
        line,
        length,
        offset,
        Math.min(end, offset + line.length - length)
      );
      position += end - offset;
      if (newline === -1) {
        offset = end;
      } else {
        finishLine();
        position += 1;
        offset = end + 1;
      }
    }
  };
  return {
    append,
    text(tailStart: Buffer, tailEnd: Buffer) {
      middleEnd = position;
      append(tailStart);
      append(tailEnd);
      if (length > 0) {
        finishLine();
      }
      finishRecord();
      return used === 0 && dropped === 0
        ? ""
        : `\n[retained diagnostics]\n${retained.toString("utf-8", 0, used)}${
            dropped === 0
              ? ""
              : `[diagnostics dropped by byte budget: ${dropped}]\n`
          }[end retained diagnostics]`;
    }
  };
};

const captureOutput = (collectDiagnostics: boolean, reservedBytes: number) => {
  const buffer = Buffer.alloc(512 * 1024 - reservedBytes);
  const headSize = 64 * 1024;
  const tail = buffer.subarray(headSize);
  const diagnostics = collectDiagnostics ? captureDiagnostics(headSize) : null;
  let headLength = 0;
  let tailLength = 0;
  let tailOffset = 0;
  let truncated = false;
  return {
    get truncated() {
      return truncated;
    },
    append: (chunk: Buffer) => {
      const headBytes = chunk.copy(
        buffer,
        headLength,
        0,
        Math.min(chunk.length, headSize - headLength)
      );
      headLength += headBytes;
      const remaining = chunk.subarray(headBytes);
      const evicted = tailLength + remaining.length - tail.length;
      diagnostics?.append(chunk.subarray(0, headBytes));
      if (diagnostics !== null && evicted > 0) {
        const oldest = tailLength === tail.length ? tailOffset : 0;
        const fromTail = Math.min(evicted, tailLength);
        const first = Math.min(fromTail, tail.length - oldest);
        diagnostics.append(tail.subarray(oldest, oldest + first));
        diagnostics.append(tail.subarray(0, fromTail - first));
        diagnostics.append(remaining.subarray(0, evicted - fromTail));
      }
      truncated ||= evicted > 0;
      tailLength = Math.min(tailLength + remaining.length, tail.length);
      const retained = remaining.subarray(-tail.length);
      const first = Math.min(retained.length, tail.length - tailOffset);
      retained.copy(tail, tailOffset, 0, first);
      retained.copy(tail, 0, first);
      tailOffset = (tailOffset + retained.length) % tail.length;
    },
    text(failed: boolean) {
      if (!truncated) {
        return buffer.toString("utf-8", 0, headLength + tailLength);
      }
      const parts = [
        tail.subarray(tailOffset),
        tail.subarray(0, tailOffset)
      ] as const;
      const retainedTail = Buffer.concat(parts);
      let tailStart = 0;
      while (tailStart < 3 && isUtf8Continuation(retainedTail[tailStart])) {
        tailStart += 1;
      }
      return `${buffer.toString("utf-8", 0, completeUtf8End(buffer, headSize))}\n${truncationNotice}${
        failed ? (diagnostics?.text(...parts) ?? "") : ""
      }\n${retainedTail.toString("utf-8", tailStart)}`;
    }
  };
};

export const runPhase = async (
  {
    phase,
    executable,
    args,
    outputSuffix = ""
  }: {
    phase: Phase;
    executable: string;
    args: readonly string[];
    outputSuffix?: string;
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
    env: {},
    stdio: ["pipe", "pipe", "pipe", "pipe"]
  });
  const collectDiagnostics = ["lake check", "lake diagnostics"].includes(phase);
  const reservedBytes =
    Buffer.byteLength(outputSuffix) + Number(outputSuffix !== "");
  const stdout = captureOutput(collectDiagnostics, reservedBytes);
  const stderr = captureOutput(collectDiagnostics, reservedBytes);
  const status = Buffer.alloc(1024);
  let statusLength = 0;
  child.stdout?.on("data", stdout.append);
  child.stderr?.on("data", stderr.append);
  child.stdio[3]?.on("data", (chunk: Buffer) => {
    statusLength += chunk.copy(status, statusLength);
  });
  const stop = () => {
    const { pid, exitCode, signalCode } = child;
    if (pid !== undefined && exitCode === null && signalCode === null) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if (
          !(error instanceof Error && "code" in error && error.code === "ESRCH")
        ) {
          child.kill("SIGKILL");
        }
      }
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
  const timeout = clock.setTimeout(() => {
    timedOut = true;
    stop();
  }, phaseTimeout[phase]);
  let code: number | null = null;
  try {
    code = await closed.promise;
  } finally {
    clock.clearTimeout(timeout);
    child.off("error", onError);
  }
  signal.throwIfAborted();
  const resultCode = timedOut || childFailed ? null : code;
  const failed = ![null, 0, 2].includes(resultCode);
  const stdoutText = stdout.text(failed);
  const stderrText = stderr.text(failed);
  const output = `${stdoutText}${
    stdoutText !== "" &&
    stderrText !== "" &&
    !stdoutText.endsWith("\n") &&
    !stderrText.startsWith("\n")
      ? "\n"
      : ""
  }${stderrText}`.trim();
  const elapsed = Math.round(performance.now() - started);
  tracePhase(
    resultCode === null
      ? `${phase} did not complete (${elapsed} ms)`
      : `${phase} exited ${resultCode} (${elapsed} ms)`
  );
  const timeoutNotice = timedOut
    ? `${phase} timed out after ${phaseTimeout[phase] / 1000} seconds.${
        phase === "lake check"
          ? ` Set LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS to a whole number from ${defaultLakeCheckSeconds} to ${maxLakeCheckSeconds} seconds to change this limit.`
          : ""
      }`
    : null;
  const sandboxStartupFailed = [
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
      ? `Bubblewrap could not start the Linux sandbox.\n${stderrText.split("\n", 1).join("")}`.trimEnd()
      : null,
    timeoutNotice,
    output: [
      resultCode === null
        ? `${timeoutNotice ?? `${phase} could not start or was interrupted.`}\n${
            stdout.truncated || stderr.truncated ? `${truncationNotice}\n` : ""
          }${output.slice(-(2048 - reservedBytes))}`.trim()
        : output,
      outputSuffix
    ]
      .filter(Boolean)
      .join("\n")
  };
};
