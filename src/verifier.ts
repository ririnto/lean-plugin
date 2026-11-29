import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, lstat, mkdtemp, realpath, rm, stat } from "node:fs/promises";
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
    const header = diagnosticHeader.test(
      stripVTControlCharacters(line.toString("utf-8", 0, length))
    );
    if (header) {
      finishRecord();
    }
    if (
      (header && position > headSize && lineStart < middleEnd) ||
      recordSize > 0
    ) {
      recordSize += line.copy(record, recordSize, 0, length);
      if (position - lineStart > line.length) {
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
      const droppedNotice =
        dropped === 0
          ? ""
          : `[diagnostics dropped by byte budget: ${dropped}]\n`;
      return used === 0 && dropped === 0
        ? ""
        : `\n[retained diagnostics]\n${retained.toString("utf-8", 0, used)}${droppedNotice}[end retained diagnostics]`;
    }
  };
};

const captureOutput = (collectDiagnostics: boolean) => {
  const buffer = Buffer.alloc(512 * 1024);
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
      let output: string;
      if (truncated) {
        const tailStart = tail.subarray(tailOffset);
        const tailEnd = tail.subarray(0, tailOffset);
        const middle = failed
          ? (diagnostics?.text(tailStart, tailEnd) ?? "")
          : "";
        output = `${buffer.toString("utf-8", 0, headSize)}\n${truncationNotice}${middle}\n${Buffer.concat([tailStart, tailEnd]).toString("utf-8")}`;
      } else {
        output = buffer.toString("utf-8", 0, headLength + tailLength);
      }
      return output;
    }
  };
};

const execute = async (
  phase: Phase,
  args: readonly string[]
): Promise<CommandResult> => {
  const started = performance.now();
  tracePhase(`${phase} started (limit ${phaseTimeout[phase]} ms)`);
  const child = spawn(bubblewrap, args, { env: {} });
  const collectDiagnostics =
    phase === "lake check" || phase === "lake diagnostics";
  const stdout = captureOutput(collectDiagnostics);
  const stderr = captureOutput(collectDiagnostics);
  child.stdout.on("data", stdout.append);
  child.stderr.on("data", stderr.append);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill("SIGKILL");
  }, phaseTimeout[phase]);
  let code: unknown;
  try {
    [code] = (await once(child, "close")) as unknown[];
  } catch {
    child.stdout.destroy();
    child.stderr.destroy();
  } finally {
    clearTimeout(timeout);
  }
  const failed =
    !timedOut && typeof code === "number" && code !== 0 && code !== 2;
  const output = `${stdout.text(failed)}${stderr.text(failed)}`.trim();
  const elapsed = Math.round(performance.now() - started);
  if (timedOut || typeof code !== "number") {
    tracePhase(`${phase} did not complete (${elapsed} ms)`);
    return {
      code: null,
      output: `${phase} could not start or exceeded its execution limits.\n${
        stdout.truncated || stderr.truncated ? `${truncationNotice}\n` : ""
      }${output.slice(-2048)}`.trim()
    };
  }
  tracePhase(`${phase} exited ${code} (${elapsed} ms)`);
  return { code, output };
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
    "--new-session",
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

const probeProofSandbox = async (
  namespace: readonly string[]
): Promise<Result | null> => {
  const lookup = await execute("bubblewrap lookup", [
    ...namespace,
    "--",
    "which",
    bubblewrap
  ]);
  if (lookup.code !== 0 || lookup.output !== bubblewrap) {
    return {
      status: "unavailable",
      output: `Lake cannot resolve Bubblewrap inside the outer sandbox. ${
        lookup.output
      }`
    };
  }

  const nested = await execute("nested bubblewrap", [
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
  ]);
  return nested.code === 0
    ? null
    : {
        status: "unavailable",
        output: `Lake's nested Bubblewrap sandbox could not start. ${nested.output}`
      };
};

const checkPackage = async (
  project: string,
  namespace: readonly string[],
  source: string | null
): Promise<Result> => {
  const staging = await mkdtemp("/tmp/lean-plugin-");
  try {
    const copy = path.join(staging, "project");
    await cp(project, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (entry) =>
        !path.relative(project, entry).split(path.sep).includes(".git")
    });
    const { code, output } = await execute(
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
      ]
    );
    if (code === 0) {
      return { status: "passed", output };
    }
    if (code === null || code === 2 || output.startsWith("bwrap:")) {
      return { status: "unavailable", output };
    }
    return { status: "failed", output };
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

export const runLean = async (operation: Operation): Promise<Result> => {
  const {
    LEAN_PLUGIN_PROJECT: projectInput = "",
    LEAN_PLUGIN_TOOLCHAIN: toolchainInput = ""
  } = process.env;
  if (operation.kind === "diagnostics" && !eligibleRequest(operation.file)) {
    return invalidSource;
  }
  if (path.isAbsolute(projectInput)) {
    const environmentReady =
      process.platform === "linux" && path.isAbsolute(toolchainInput);
    try {
      const project = await realpath(projectInput);
      if (
        !(await stat(project).then((info) => info.isDirectory())) ||
        project === "/" ||
        project === process.env.HOME
      ) {
        return missingEnvironment;
      }
      const source =
        operation.kind === "diagnostics"
          ? await canonicalSource(project, operation.file)
          : null;
      if (operation.kind === "diagnostics" && source === null) {
        return invalidSource;
      }
      if (environmentReady) {
        const toolchain = await approvedToolchain(project, toolchainInput);
        const namespace = await namespaceArgs(toolchain);
        const probe = await execute("lean version", [
          ...namespace,
          "--",
          "/toolchain/bin/lean",
          "--version"
        ]);
        if (
          probe.code !== 0 ||
          !probe.output.startsWith(`Lean (version ${leanVersion},`)
        ) {
          return {
            status: "unavailable",
            output: `The Linux sandbox must start official Lean ${leanVersion}.`
          };
        }
        if (operation.kind === "verify") {
          const missing = await probeProofSandbox(namespace);
          if (missing !== null) {
            return missing;
          }
        }
        return await checkPackage(project, namespace, source);
      }
    } catch {
      if (environmentReady) {
        return {
          status: "unavailable",
          output:
            "Check the Bubblewrap installation, unpacked Lean release, and prepared Lake workspace."
        };
      }
    }
  }
  return missingEnvironment;
};
