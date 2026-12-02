import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { Phase } from "./lean-process.ts";
import { runPhase } from "./lean-process.ts";
import {
  approvedToolchain,
  canonicalSource,
  eligibleRequest,
  withStagedWorkspace
} from "./workspace.ts";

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

const runSandboxPhase = async (
  phase: Phase,
  args: readonly string[],
  signal: AbortSignal,
  outputSuffix?: string
) =>
  await runPhase(
    {
      phase,
      executable: bubblewrap,
      args: ["--json-status-fd", "3", ...args],
      outputSuffix
    },
    { signal, clock: globalThis }
  );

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

const unavailablePhase = (
  command: Awaited<ReturnType<typeof runPhase>>,
  fallback: string
): Result => ({
  status: "unavailable",
  output: command.timeoutNotice ?? command.sandboxStartupNotice ?? fallback
});

const probeProofSandbox = async (
  namespace: readonly string[],
  signal: AbortSignal
): Promise<Result | null> => {
  const lookup = await runSandboxPhase(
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
    const nested = await runSandboxPhase(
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
): Promise<Result> =>
  await withStagedWorkspace(
    { project, source },
    signal,
    async ({ copy, digest }) => {
      const { code, output, sandboxStartupFailed } = await runSandboxPhase(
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
    }
  );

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
            const probe = await runSandboxPhase(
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
