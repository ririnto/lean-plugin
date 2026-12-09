import path from "node:path";

import { runPhase } from "./lean-process.ts";

const profile = `(version 1)
(deny default)
(import "system.sb")
(deny network*)
(deny appleevent-send)
(deny mach-lookup)
(deny mach-register)
(allow file-read-metadata (path-ancestors (param "WORK")) (path-ancestors (param "TOOLCHAIN")))
(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin") (subpath (param "TOOLCHAIN")) (subpath (param "WORK")))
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
  const cwd = diagnostics ? task.copy : "/";
  return await runPhase(
    {
      phase: task.phase,
      executable: "/usr/bin/sandbox-exec",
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
        `WORK=${diagnostics ? cwd : "/dev/null"}`,
        "-p",
        profile,
        ...(diagnostics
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
