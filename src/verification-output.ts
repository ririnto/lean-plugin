import { stripVTControlCharacters } from "node:util";

import { captureMessages } from "./diagnostics.ts";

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

export const createOutputCapture = ({
  collectDiagnostics,
  source,
  cwd = "/project",
  outputSuffix = ""
}: {
  source?: string;
  cwd?: string;
  collectDiagnostics: boolean;
  outputSuffix?: string;
}) => {
  const reservedBytes =
    Buffer.byteLength(outputSuffix) + Number(outputSuffix !== "");
  const stdout = captureOutput(collectDiagnostics, reservedBytes);
  const stderr = captureOutput(collectDiagnostics, reservedBytes);
  const messages =
    source === undefined
      ? undefined
      : captureMessages(source, cwd, stdout.append);
  return {
    stdout: messages?.append ?? stdout.append,
    stderr: stderr.append,
    finish(
      outcome:
        | { kind: "exited"; code: number }
        | { kind: "interrupted"; notice: string }
    ) {
      const failed =
        outcome.kind === "exited" && outcome.code !== 0 && outcome.code !== 2;
      const entries = messages?.finish();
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
      return {
        output: [
          outcome.kind === "interrupted"
            ? `${outcome.notice}\n${
                stdout.truncated || stderr.truncated
                  ? `${truncationNotice}\n`
                  : ""
              }${output.slice(-(2048 - reservedBytes))}`.trim()
            : output,
          outputSuffix
        ]
          .filter(Boolean)
          .join("\n"),
        messages: entries,
        stderr: stderrText
      };
    }
  };
};
