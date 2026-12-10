import { lstat, mkdtempDisposable, realpath } from "node:fs/promises";
import path from "node:path";

import { lakeCheckTimeout, runPhase } from "./lean-process.ts";

const profile = `(version 1)
(deny default)
(import "system.sb")
(deny network*)
(deny appleevent-send)
(deny mach-lookup)
(deny mach-register)
;; /bin/sh reads the system shell selection on macOS 15.
(allow file-read* (literal "/private/var/select/sh"))
(allow file-read-metadata (path-ancestors (param "WORK")) (path-ancestors (param "TOOLCHAIN")))
(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin") (subpath (param "TOOLCHAIN")) (subpath (param "WORK")))
;; The pinned Lean uses libuv, which needs posix_spawn on macOS.
(deny syscall-unix (syscall-number SYS_setpgid SYS_setsid))
(allow process-fork)
(allow process-exec (subpath (param "TOOLCHAIN")) (subpath "/bin") (subpath "/usr/bin") (subpath (param "WORK")))
(unless (equal? (param "WORK") "/dev/null")
  (allow file-write* (subpath (param "WORK"))))`;

export const runMacPhase = async (
  toolchain: string,
  signal: AbortSignal,
  task:
    | { phase: "lean version" }
    | {
        phase: "lake check";
        copy: string;
        exportFile: string;
        deadline: number;
      }
    | {
        phase: "lake diagnostics";
        copy: string;
        source: string;
        outputSuffix: string;
      }
) => {
  const diagnostics = task.phase === "lake diagnostics";
  const cwd = task.phase === "lean version" ? "/" : task.copy;
  let command = [path.join(toolchain, "bin/lean"), "--version"];
  if (task.phase === "lake check") {
    command = [path.join(toolchain, "bin/lake"), "check"];
  } else if (diagnostics) {
    command = [
      path.join(toolchain, "bin/lake"),
      "lean",
      path.join(cwd, path.relative("/project", task.source))
    ];
  }
  return await runPhase(
    {
      phase: task.phase,
      executable: "/usr/bin/sandbox-exec",
      sandboxStatus: "macOS",
      cwd,
      env: {
        PATH: `${toolchain}/bin:/usr/bin:/bin`,
        HOME: cwd,
        TMPDIR: cwd,
        LAKE_NO_CACHE: "1",
        ...(task.phase === "lake check" ? { LAKE_CHECK_EXPORT: "1" } : {})
      },
      args: [
        "-D",
        `TOOLCHAIN=${toolchain}`,
        "-D",
        `WORK=${task.phase === "lean version" ? "/dev/null" : cwd}`,
        "-p",
        profile,
        "/bin/sh",
        "-c",
        // Only the launcher can write the status FD. 126/127 mean exec failed.
        `"$@" 3>&-; code=$?; case "$code" in 126|127) ;; *) printf '{"exit-code":%d}\\n' "$code" >&3;; esac; exit "$code"`,
        "lean-plugin",
        ...command
      ],
      outputSuffix: diagnostics ? task.outputSuffix : "",
      ...(task.phase === "lake check"
        ? { exportFile: task.exportFile, deadline: task.deadline }
        : {})
    },
    { signal, clock: globalThis }
  );
};

// Seatbelt cannot apply a second profile to the same process. Export in the
// adapter's offline sandbox, then let Lake sandbox its own kernel checker.
export const verifyMacPackage = async (
  toolchain: string,
  copy: string,
  signal: AbortSignal
) => {
  const manifest = await lstat(path.join(copy, "lake-manifest.json")).catch(
    () => null
  );
  if (manifest?.isFile() !== true) {
    return {
      code: 2,
      output:
        "Prepare a regular lake-manifest.json in the approved project before verification.",
      sandboxStartupFailed: false
    };
  }
  const deadline = performance.now() + lakeCheckTimeout;
  await using staging = await mkdtempDisposable("/tmp/lean-proof-");
  const work = await realpath(staging.path);
  const exportFile = path.join(work, "package.ndjson");
  const exported = await runMacPhase(toolchain, signal, {
    phase: "lake check",
    copy,
    exportFile,
    deadline
  });
  if (exported.code !== 0) {
    return exported;
  }
  if (performance.now() >= deadline) {
    return {
      code: null,
      output: `lake check timed out after ${lakeCheckTimeout / 1000} seconds.`,
      sandboxStartupFailed: false
    };
  }
  const replay = await runPhase(
    {
      phase: "lake check",
      executable: path.join(toolchain, "bin/lake"),
      args: ["check", "--from-export", exportFile],
      cwd: work,
      env: { PATH: `${toolchain}/bin:/usr/bin:/bin`, HOME: work, TMPDIR: work },
      deadline
    },
    { signal, clock: globalThis }
  );
  return {
    ...replay,
    sandboxStartupFailed:
      replay.code !== 0 && /^sandbox-exec: sandbox_apply:/mu.test(replay.output)
  };
};
