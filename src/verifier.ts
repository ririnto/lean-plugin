import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { Diagnostics } from "./diagnostics.ts";
import type { Phase } from "./lean-process.ts";
import { runPhase } from "./lean-process.ts";
import { leanVersion } from "./lean-version.ts";
import { runMacPhase, verifyMacPackage } from "./macos-sandbox.ts";
import {
  approvedToolchain,
  canonicalSource,
  eligibleRequest,
  pluginData,
  selectProject,
  withStagedWorkspace
} from "./workspace.ts";

const bubblewrap = "/usr/bin/bwrap";
const roots = [
  "/bin",
  "/lib",
  "/lib64",
  "/usr/bin",
  "/usr/lib",
  "/usr/lib64"
] as const;

type Operation = { readonly project?: string } & (
  | { readonly kind: "verify" }
  | { readonly kind: "diagnostics"; readonly file: string }
);

interface Result extends Partial<Diagnostics> {
  readonly project?: string;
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
  if (lookup.code !== 0 || lookup.output !== bubblewrap) {
    return unavailablePhase(
      lookup,
      `Lake cannot resolve Bubblewrap inside the outer sandbox. ${
        lookup.output
      }`
    );
  }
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
  return nested.code === 0
    ? null
    : unavailablePhase(
        nested,
        `Lake's nested Bubblewrap sandbox could not start. ${nested.output}`
      );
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

export const invalidProject = (requested?: string): Result => ({
  status: requested === undefined ? "unavailable" : "invalid_input",
  output:
    "Choose an absolute, host-approved Lake project with a regular lakefile.lean or lakefile.toml. Supply project when the server has no usable default. Home, root and plugin directories cannot serve as defaults."
});

const managedToolchain = async () => {
  const base = pluginData ?? homedir();
  if (
    !path.isAbsolute(base) ||
    !["darwin", "linux"].includes(process.platform) ||
    !["x64", "arm64"].includes(process.arch)
  ) {
    return null;
  }
  const root = await realpath(base).catch(() => null);
  return root === null ||
    (pluginData !== undefined && (root === "/" || root !== pluginData))
    ? null
    : path.join(
        pluginData ?? path.join(root, ".local/share/lean-plugin"),
        `lean-${leanVersion}-${process.platform}${process.arch === "arm64" ? "_aarch64" : ""}`
      );
};

export const runLean = async (
  operation: Operation,
  signal: AbortSignal
): Promise<Result> => {
  signal.throwIfAborted();
  if (operation.kind === "diagnostics" && !eligibleRequest(operation.file)) {
    return invalidSource;
  }
  const project = await selectProject(operation.project).catch(() => null);
  signal.throwIfAborted();
  if (project === null) {
    return invalidProject(operation.project);
  }
  const source =
    operation.kind === "diagnostics"
      ? await canonicalSource(project, operation.file)
      : null;
  signal.throwIfAborted();
  if (operation.kind === "diagnostics" && source === null) {
    return invalidSource;
  }
  const { LEAN_SYSROOT } = process.env;
  const directory = LEAN_SYSROOT ?? (await managedToolchain());
  if (directory === null) {
    return {
      status: "unavailable",
      output:
        "Managed Lean requires an accessible absolute home directory or canonical PLUGIN_DATA directory on Linux or macOS (x64 or arm64)."
    };
  }
  const toolchain = path.isAbsolute(directory)
    ? await approvedToolchain(project, directory).catch(() => null)
    : null;
  signal.throwIfAborted();
  if (
    toolchain === null ||
    (LEAN_SYSROOT === undefined && toolchain !== directory)
  ) {
    return {
      status: "unavailable",
      output:
        LEAN_SYSROOT === undefined
          ? `Install the official ${path.basename(directory)} release under ${pluginData === undefined ? "~/.local/share/lean-plugin" : "PLUGIN_DATA"} or set LEAN_SYSROOT to its absolute unpacked path outside the project.`
          : "Set LEAN_SYSROOT to the absolute path of the unpacked Lean toolchain."
    };
  }
  try {
    const result = await checkApproved(project, toolchain, source, signal);
    signal.throwIfAborted();
    return { ...result, project };
  } catch {
    signal.throwIfAborted();
    return {
      status: "unavailable",
      output:
        process.platform === "darwin"
          ? "Check the macOS sandbox, unpacked Lean release, and prepared Lake workspace."
          : "Check the Bubblewrap installation, unpacked Lean release, and prepared Lake workspace."
    };
  }
};
