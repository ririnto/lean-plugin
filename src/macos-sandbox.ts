import { lstat } from "node:fs/promises";
import path from "node:path";

import { runPhase } from "./lean-process.ts";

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
        phase: "lake diagnostics";
        copy: string;
        source: string;
        outputSuffix: string;
      }
) => {
  const diagnostics = task.phase === "lake diagnostics";
  const cwd = task.phase === "lean version" ? "/" : task.copy;
  let command = [path.join(toolchain, "bin/lean"), "--version"];
  if (diagnostics) {
    command = [
      path.join(toolchain, "bin/lake"),
      "lean",
      path.join(cwd, path.relative("/project", task.source)),
      "--",
      "--json"
    ];
  }
  return await runPhase(
    {
      phase: task.phase,
      source: diagnostics ? task.source : undefined,
      executable: "/usr/bin/sandbox-exec",
      sandboxStatus: "macOS",
      cwd,
      env: {
        PATH: `${toolchain}/bin:/usr/bin:/bin`,
        HOME: cwd,
        TMPDIR: cwd,
        LAKE_NO_CACHE: "1"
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
      outputSuffix: diagnostics ? task.outputSuffix : ""
    },
    { signal, clock: globalThis }
  );
};

export const verifyMacPackage = async (
  toolchain: string,
  copy: string,
  signal: AbortSignal
) => {
  // Lake grants write access to the canonical .lake directory. Keep that grant
  // inside the disposable copy, even when the approved project uses links.
  const lakeDir = await lstat(path.join(copy, ".lake")).catch(
    (error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return null;
      }
      throw error;
    }
  );
  if (lakeDir !== null && !lakeDir.isDirectory()) {
    return {
      code: 2,
      output: "Use an ordinary .lake directory in the approved macOS project.",
      sandboxStartupFailed: false
    };
  }
  const scratch = path.dirname(copy);
  const result = await runPhase(
    {
      phase: "lake check",
      executable: path.join(toolchain, "bin/lake"),
      args: ["check"],
      cwd: copy,
      env: {
        PATH: `${toolchain}/bin:/usr/bin:/bin`,
        HOME: scratch,
        TMPDIR: scratch,
        LAKE_NO_CACHE: "1"
      }
    },
    { signal, clock: globalThis }
  );
  return {
    ...result,
    sandboxStartupFailed:
      result.code !== 0 && /^sandbox-exec: sandbox_apply:/mu.test(result.output)
  };
};
