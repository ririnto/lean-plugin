import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";

import { profile } from "../../runtime/src/runtime-sandbox.ts";
import { runPhase } from "./lean-process.ts";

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
        "-D",
        `WRITE=${task.phase === "lean version" ? "/dev/null" : cwd}`,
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
  const manifest = await lstat(path.join(copy, "lake-manifest.json")).catch(
    () => null
  );
  if (manifest?.isFile() !== true) {
    return {
      code: 2,
      output:
        "Provide a regular lake-manifest.json before offline verification.",
      sandboxStartupFailed: false
    };
  }
  const lakeDir = path.join(copy, ".lake");
  const info = await lstat(lakeDir).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (info === null) {
    await mkdir(lakeDir);
  } else if (!info.isDirectory()) {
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
      executable: "/bin/sh",
      args: [
        "-c",
        `set -eC
LAKE_CHECK_EXPORT=1 LEAN_ABORT_ON_PANIC=1 TMPDIR="$2/.lake" /usr/bin/sandbox-exec -D "TOOLCHAIN=$1" -D "WORK=$2" -D "WRITE=$2/.lake" -p "$3" "$1/bin/lake" check > "$4"
test -s "$4"
exec "$1/bin/lake" check --from-export "$4"`,
        "lean-check",
        toolchain,
        copy,
        profile,
        path.join(scratch, "proof.export")
      ],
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
