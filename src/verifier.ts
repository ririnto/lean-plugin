import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants } from "node:fs";
import { cp, lstat, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

const bubblewrap = "/usr/bin/bwrap";
const leanVersion = "4.36.0";
const roots = [
  "/bin",
  "/lib",
  "/lib64",
  "/usr/bin",
  "/usr/lib",
  "/usr/lib64"
] as const;

type Operation =
  | { readonly kind: "verify" }
  | { readonly kind: "diagnostics"; readonly file: string };

interface Result {
  readonly status: "passed" | "failed" | "unavailable" | "invalid_input";
  readonly output: string;
}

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

type Phase = keyof typeof phaseTimeout;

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

const execute = async (
  phase: Phase,
  args: readonly string[],
  signal: AbortSignal,
  outputSuffix = ""
): Promise<CommandResult> => {
  signal.throwIfAborted();
  const started = performance.now();
  tracePhase(`${phase} started (limit ${phaseTimeout[phase]} ms)`);
  const child = spawn(bubblewrap, ["--json-status-fd", "3", ...args], {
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
  const timeout = setTimeout(() => {
    timedOut = true;
    stop();
  }, phaseTimeout[phase]);
  let code: number | null = null;
  try {
    code = await closed.promise;
  } finally {
    clearTimeout(timeout);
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

const nestedPath = (root: string, descendant: string) => {
  const child = path.relative(root, descendant);
  return (
    child !== "" &&
    child !== ".." &&
    !child.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(child)
  );
};

const eligibleRequest = (file: string) =>
  !path.isAbsolute(file) &&
  file.endsWith(".lean") &&
  !file.includes("\0") &&
  !file
    .split(process.platform === "win32" ? /[/\\]/u : path.sep)
    .includes("..");

const usesOrdinaryComponents = async (
  parent: string,
  [entry, ...rest]: string[]
): Promise<boolean> => {
  if (entry === undefined) {
    return true;
  }
  const current = path.join(parent, entry);
  return (
    !(await lstat(current).then((info) => info.isSymbolicLink())) &&
    (await usesOrdinaryComponents(current, rest))
  );
};

const canonicalSource = async (project: string, file: string) => {
  const source = path.join(project, file);
  try {
    if (
      nestedPath(project, source) &&
      (await usesOrdinaryComponents(
        project,
        path.relative(project, source).split(path.sep)
      ))
    ) {
      const canonical = await realpath(source);
      if (canonical === source) {
        return (await stat(canonical).then((info) => info.isFile()))
          ? `/project/${path.relative(project, canonical)}`
          : null;
      }
    }
  } catch {
    return null;
  }
  return null;
};

const whichAlternative = "/etc/alternatives/which";
const whichDebianutils = "/usr/bin/which.debianutils";

const namespaceArgs = async (toolchain: string) => {
  const mounts = await Promise.all(
    roots.map(async (root) => {
      const source = await realpath(root).catch(() => null);
      return source === null ? [] : ["--ro-bind", source, root];
    })
  );
  const whichTarget = await realpath(whichAlternative).catch(() => null);

  return [
    "--unshare-all",
    "--die-with-parent",
    "--clearenv",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/home/lean",
    "--dir",
    "/root",
    "--dir",
    "/run/user",
    "--dir",
    "/var",
    "--setenv",
    "HOME",
    "/home/lean",
    "--setenv",
    "PATH",
    "/toolchain/bin:/usr/bin:/bin",
    "--setenv",
    "LAKE_NO_CACHE",
    "1",
    "--setenv",
    "COMPARATOR_BWRAP",
    bubblewrap,
    ...mounts.flat(),
    // Lake runs `which` even for an absolute executable path.
    ...(whichTarget === whichDebianutils
      ? ["--symlink", whichDebianutils, whichAlternative]
      : []),
    "--ro-bind",
    toolchain,
    "/toolchain"
  ];
};

const approvedToolchain = async (project: string, toolchainInput: string) => {
  const toolchain = await realpath(toolchainInput);
  if (
    toolchain === "/" ||
    project === toolchain ||
    nestedPath(project, toolchain) ||
    nestedPath(toolchain, project)
  ) {
    throw new Error(
      "Project and toolchain must be separate, dedicated directories."
    );
  }
  await Promise.all(
    ["lean", "lake"].map(async (name) => {
      const filename = path.join(toolchain, "bin", name);
      const info = await stat(filename);
      if ((await realpath(filename)) !== filename || !info.isFile()) {
        throw new Error(
          "Use an unpacked official Lean release, not executable symlinks or elan shims."
        );
      }
    })
  );
  return toolchain;
};

const unavailablePhase = (
  command: CommandResult,
  fallback: string
): Result => ({
  status: "unavailable",
  output: command.timeoutNotice ?? command.sandboxStartupNotice ?? fallback
});

const probeProofSandbox = async (
  namespace: readonly string[],
  signal: AbortSignal
): Promise<Result | null> => {
  const lookup = await execute(
    "bubblewrap lookup",
    [...namespace, "--", "which", bubblewrap],
    signal
  );
  let result: Result | null = null;
  if (lookup.code !== 0 || lookup.output !== bubblewrap) {
    result = unavailablePhase(
      lookup,
      `Lake cannot resolve Bubblewrap inside the outer sandbox. ${
        lookup.output
      }`
    );
  } else {
    const nested = await execute(
      "nested bubblewrap",
      [
        ...namespace,
        "--",
        bubblewrap,
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--ro-bind",
        "/",
        "/",
        "--tmpfs",
        "/home",
        "--tmpfs",
        "/root",
        "--tmpfs",
        "/run/user",
        "--tmpfs",
        "/run",
        "--tmpfs",
        "/var",
        "--tmpfs",
        "/tmp",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--chdir",
        "/",
        "--",
        "/bin/true"
      ],
      signal
    );
    if (nested.code !== 0) {
      result = unavailablePhase(
        nested,
        `Lake's nested Bubblewrap sandbox could not start. ${nested.output}`
      );
    }
  }
  return result;
};

const checkPackage = async (
  project: string,
  namespace: readonly string[],
  source: string | null,
  signal: AbortSignal
): Promise<Result> => {
  signal.throwIfAborted();
  const staging = await mkdtemp("/tmp/lean-plugin-");
  try {
    const copy = path.join(staging, "project");
    await cp(project, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (entry) => {
        signal.throwIfAborted();
        return !path.relative(project, entry).split(path.sep).includes(".git");
      }
    });
    let digest: string | null = null;
    if (source !== null && process.env.LEAN_PLUGIN_DIAGNOSTICS_SHA256 === "1") {
      const relative = path.relative("/project", source);
      try {
        if ((await canonicalSource(copy, relative)) === source) {
          signal.throwIfAborted();
          await using file = await open(
            path.join(copy, relative),
            constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK
          );
          const info = await file.stat();
          if (info.isFile()) {
            const hash = createHash("sha256");
            const stream =
              info.size === 0
                ? null
                : file.createReadStream({
                    autoClose: false,
                    end: info.size - 1,
                    signal
                  });
            for await (const chunk of stream ?? []) {
              if (!Buffer.isBuffer(chunk)) {
                throw new TypeError(
                  "Expected bytes from the staged source file."
                );
              }
              hash.update(chunk);
            }
            if ((stream?.bytesRead ?? 0) === info.size) {
              digest = hash.digest("hex");
            }
          }
        }
      } catch {
        signal.throwIfAborted();
        digest = null;
      }
    }
    const { code, output, sandboxStartupFailed } = await execute(
      source === null ? "lake check" : "lake diagnostics",
      [
        ...namespace,
        "--bind",
        copy,
        "/project",
        "--chdir",
        "/project",
        "--",
        "/toolchain/bin/lake",
        ...(source === null ? ["check"] : ["lean", source])
      ],
      signal,
      digest === null
        ? ""
        : `Copied diagnostics file SHA-256: ${digest}\nThis digest identifies those copied file bytes alone.\nIts scope excludes imports, toolchain files, the current workspace, an atomic snapshot, and the full set of inputs Lean reads.`
    );
    let status: Result["status"] = "failed";
    if (code === 0) {
      status = "passed";
    } else if (code === null || code === 2 || sandboxStartupFailed) {
      status = "unavailable";
    }
    return { status, output };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};

const invalidSource: Result = {
  status: "invalid_input",
  output:
    "Choose an existing project-relative .lean file without symlink components."
};
const missingEnvironment: Result = {
  status: "unavailable",
  output:
    "Configure absolute project and toolchain paths on Linux with Bubblewrap."
};

export const runLean = async (
  operation: Operation,
  signal: AbortSignal
): Promise<Result> => {
  signal.throwIfAborted();
  const {
    HOME: homeInput = "",
    LEAN_PLUGIN_PROJECT: projectInput = "",
    LEAN_PLUGIN_TOOLCHAIN: toolchainInput = ""
  } = process.env;
  let result = missingEnvironment;
  if (operation.kind === "diagnostics" && !eligibleRequest(operation.file)) {
    result = invalidSource;
  } else if (path.isAbsolute(projectInput)) {
    const environmentReady =
      process.platform === "linux" && path.isAbsolute(toolchainInput);
    try {
      const project = await realpath(projectInput);
      signal.throwIfAborted();
      const projectInfo = await stat(project);
      const usableDirectory = [
        projectInfo.isDirectory(),
        project !== "/"
      ].every(Boolean);
      signal.throwIfAborted();
      if (usableDirectory) {
        const home = await realpath(homeInput).catch(() => homeInput);
        signal.throwIfAborted();
        if (project === home) {
          result = {
            status: "unavailable",
            output:
              "Choose a separate project directory instead of the home directory."
          };
        } else {
          const source =
            operation.kind === "diagnostics"
              ? await canonicalSource(project, operation.file)
              : null;
          signal.throwIfAborted();
          if (operation.kind === "diagnostics" && source === null) {
            result = invalidSource;
          } else if (environmentReady) {
            const toolchain = await approvedToolchain(project, toolchainInput);
            signal.throwIfAborted();
            const namespace = await namespaceArgs(toolchain);
            const probe = await execute(
              "lean version",
              [...namespace, "--", "/toolchain/bin/lean", "--version"],
              signal
            );
            result = [
              probe.code === 0,
              probe.output.startsWith(`Lean (version ${leanVersion},`)
            ].every(Boolean)
              ? ((operation.kind === "verify"
                  ? await probeProofSandbox(namespace, signal)
                  : null) ??
                (await checkPackage(project, namespace, source, signal)))
              : unavailablePhase(
                  probe,
                  probe.missingExecutable
                    ? `Bubblewrap is missing at ${bubblewrap}.`
                    : `The Linux sandbox must start official Lean ${leanVersion}.`
                );
          }
        }
      }
    } catch {
      signal.throwIfAborted();
      if (environmentReady) {
        result = {
          status: "unavailable",
          output:
            "Check the Bubblewrap installation, unpacked Lean release, and prepared Lake workspace."
        };
      }
    }
  }
  signal.throwIfAborted();
  return result;
};
