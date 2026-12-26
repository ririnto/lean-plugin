import path from "node:path";

import { z } from "zod/v4";

const position = z.object({
  line: z.int().positive(),
  column: z.int().nonnegative()
});
const severity = z.enum(["error", "warning", "information"]);
const leanMessage = z.object({
  fileName: z.string(),
  pos: position,
  endPos: position.nullish().catch(undefined),
  severity,
  data: z.string()
});
const entry = position.extend({
  file: z.string(),
  endPos: position.optional(),
  severity,
  message: z.string()
});
const maxEntries = 64;
export const diagnosticFields = z.object({
  diagnostics: z.array(entry).max(maxEntries),
  diagnosticsTruncated: z.boolean()
});
export type Diagnostics = z.infer<typeof diagnosticFields>;

const objectStart = "{".codePointAt(0);
const parseMessage = (line: Buffer) => {
  if (line[0] !== objectStart) {
    return null;
  }
  try {
    return leanMessage.safeParse(JSON.parse(line.toString())).data;
  } catch {
    return null;
  }
};

export const captureMessages = (
  source: string,
  root: string,
  write: (chunk: Buffer) => void
) => {
  const file = path.relative("/project", source);
  const absolute = path.join(root, file);
  const result: Diagnostics = { diagnostics: [], diagnosticsTruncated: false };
  const line = Buffer.alloc(64 * 1024);
  let used = 0;
  let overflow = false;
  const emit = () => {
    const bytes = line.subarray(0, used);
    used = 0;
    const parsed = parseMessage(bytes);
    if (!parsed || (parsed.fileName !== absolute && parsed.fileName !== file)) {
      write(bytes);
      return;
    }
    const { data, pos, endPos, severity: level } = parsed;
    const prefix =
      level === "information"
        ? ""
        : `${file}:${pos.line}:${pos.column}: ${level}: `;
    write(Buffer.from(`${prefix}${data}${data.endsWith("\n") ? "" : "\n"}`));
    if (result.diagnostics.length >= maxEntries) {
      result.diagnosticsTruncated = true;
      return;
    }
    const text = data.trimEnd();
    const message = text.slice(0, 4096).replace(/[\uD800-\uDBFF]$/u, "");
    result.diagnosticsTruncated ||= message.length < text.length;
    result.diagnostics.push({
      file,
      ...pos,
      ...(endPos ? { endPos } : {}),
      severity: level,
      message: message || level
    });
  };
  return {
    append: (chunk: Buffer) => {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline + 1;
        if (!overflow && used + end - start > line.length) {
          result.diagnosticsTruncated ||=
            (used === 0 ? chunk[start] : line[0]) === objectStart;
          write(line.subarray(0, used));
          used = 0;
          overflow = true;
        }
        if (overflow) {
          write(chunk.subarray(start, end));
          overflow = newline === -1;
        } else {
          used += chunk.copy(line, used, start, end);
          if (newline !== -1) {
            emit();
          }
        }
        start = end;
      }
    },
    finish() {
      if (used > 0) {
        emit();
      }
      return result;
    }
  };
};
