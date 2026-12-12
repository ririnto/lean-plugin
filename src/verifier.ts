import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { Diagnostics } from "./diagnostics.ts";
import type { Phase } from "./lean-process.ts";
import { runPhase } from "./lean-process.ts";
import { runMacPhase, verifyMacPackage } from "./macos-sandbox.ts";
import {
  approvedToolchain,
  canonicalSource,
  eligibleRequest,
  withStagedWorkspace
} from "./workspace.ts";

const bubblewrap = "/usr/bin/bwrap";
const leanVersion = "4.38.0-nightly-2026-12-09";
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

interface Result extends Partial<Diagnostics> {
  readonly status: "passed" | "failed" | "unavailable" | "invalid_input";
  readonly output: string;
}

const runSandboxPhase = async (
  phase: Phase,
  args: readonly string[],
  signal: AbortSignal,
  outputSuffix?: string,
  source?: string
) =>
  await runPhase(
    {
      phase,
      executable: bubblewrap,
      source,
      sandboxStatus: "bubblewrap",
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

const invalidSource: Result = {
  status: "invalid_input",
  output:
    "Choose an existing project-relative .lean file without symlink components."
};

const checkPackage = async (
  project: string,
  source: string | null,
  signal: AbortSignal,
  lake: (
    copy: string,
    outputSuffix: string
  ) => Promise<
    Pick<
      Awaited<ReturnType<typeof runPhase>>,
      "code" | "output" | "sandboxStartupFailed" | "messages"
    >
  >
): Promise<Result> =>
  (await withStagedWorkspace(
    { project, source },
    signal,
    async ({ copy, digest }) => {
      const { code, output, sandboxStartupFailed, messages } = await lake(
        copy,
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
      return status === "unavailable"
        ? { status, output }
        : { status, output, ...messages };
    }
  )) ?? invalidSource;

const checkApproved = async (
  project: string,
  toolchain: string,
  source: string | null,
  signal: AbortSignal
): Promise<Result> => {
  if (process.platform === "darwin") {
    const probe = await runMacPhase(toolchain, signal, {
      phase: "lean version"
    });
    if (
      probe.code !== 0 ||
      !probe.output.startsWith(`Lean (version ${leanVersion},`)
    ) {
      return unavailablePhase(
        probe,
        `The macOS sandbox must start official Lean ${leanVersion}.`
      );
    }
    return await checkPackage(
      project,
      source,
      signal,
      async (copy, outputSuffix) =>
        source === null
          ? await verifyMacPackage(toolchain, copy, signal)
          : await runMacPhase(toolchain, signal, {
              phase: "lake diagnostics",
              copy,
              source,
              outputSuffix
            })
    );
  }
  const namespace = await namespaceArgs(toolchain);
  const probe = await runSandboxPhase(
    "lean version",
    [...namespace, "--", "/toolchain/bin/lean", "--version"],
    signal
  );
  if (
    probe.code !== 0 ||
    !probe.output.startsWith(`Lean (version ${leanVersion},`)
  ) {
    return unavailablePhase(
      probe,
      probe.missingExecutable
        ? `Bubblewrap is missing at ${bubblewrap}.`
        : `The Linux sandbox must start official Lean ${leanVersion}.`
    );
  }
  if (source === null) {
    const unavailable = await probeProofSandbox(namespace, signal);
    if (unavailable !== null) {
      return unavailable;
    }
  }
  return await checkPackage(
    project,
    source,
    signal,
    async (copy, outputSuffix) =>
      await runSandboxPhase(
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
          ...(source === null ? ["check"] : ["lean", source, "--", "--json"])
        ],
        signal,
        outputSuffix,
        source ?? undefined
      )
  );
};

const missingEnvironment: Result = {
  status: "unavailable",
  output:
    process.platform === "darwin"
      ? "Configure absolute paths to an approved Lake workspace and an unpacked macOS Lean toolchain."
      : "Configure absolute project and toolchain paths on Linux with Bubblewrap."
};

export const runLean = async (
  operation: Operation,
  signal: AbortSignal
): Promise<Result> => {
  signal.throwIfAborted();
  const {
    HOME: homeInput = "",
    LEAN_PLUGIN_PROJECT: projectInput = "",
    LEAN_SYSROOT: toolchainInput = ""
  } = process.env;
  let result = missingEnvironment;
  if (operation.kind === "diagnostics" && !eligibleRequest(operation.file)) {
    result = invalidSource;
  } else if (path.isAbsolute(projectInput)) {
    const environmentReady =
      (process.platform === "linux" || process.platform === "darwin") &&
      path.isAbsolute(toolchainInput);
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
            result = await checkApproved(project, toolchain, source, signal);
          }
        }
      }
    } catch {
      signal.throwIfAborted();
      if (environmentReady) {
        result = {
          status: "unavailable",
          output:
            process.platform === "darwin"
              ? "Check the macOS sandbox, unpacked Lean release, and prepared Lake workspace."
              : "Check the Bubblewrap installation, unpacked Lean release, and prepared Lake workspace."
        };
      }
    }
  }
  signal.throwIfAborted();
  return result;
};
