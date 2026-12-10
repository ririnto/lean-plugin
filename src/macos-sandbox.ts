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
;; Lean uses fork/exec. Keep its children in the group owned by runPhase.
(deny syscall-unix (syscall-number SYS_setpgid SYS_setsid SYS_posix_spawn))
(allow process-fork)
(allow process-exec (subpath (param "TOOLCHAIN")) (subpath "/bin") (subpath "/usr/bin") (subpath (param "WORK")))
(unless (equal? (param "WORK") "/dev/null")
  (allow file-write* (subpath (param "WORK"))))`;

export const runMacPhase = async (
  toolchain: string,
  signal: AbortSignal,
  task:
    | { phase: "lean version" }
    | { phase: "lake check"; copy: string }
    | {
        phase: "lake diagnostics";
        copy: string;
        source: string;
        outputSuffix: string;
      }
) => {
  const diagnostics = task.phase === "lake diagnostics";
  const cwd = task.phase === "lean version" ? "/" : task.copy;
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
        ...(task.phase === "lake check"
          ? [path.join(toolchain, "bin/lake"), "check"]
          : diagnostics
            ? [
                path.join(toolchain, "bin/lake"),
                "lean",
                path.join(cwd, path.relative("/project", task.source))
              ]
            : [path.join(toolchain, "bin/lean"), "--version"])
      ],
      outputSuffix: diagnostics ? task.outputSuffix : ""
    },
    { signal, clock: globalThis }
  );
};
