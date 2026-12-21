import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { leanVersion } from "../../runtime/src/lean-version.ts";
import {
  bubblewrap,
  namespaceArgs
} from "../../runtime/src/runtime-sandbox.ts";
import type { Diagnostics } from "./diagnostics.ts";
import type { installedRuntime } from "./installed-runtime.ts";
import type { runPhase } from "./lean-process.ts";
import { selectToolchain } from "./lean-runtime.ts";
import { runSandboxPhase } from "./linux-sandbox.ts";
import { runMacPhase, verifyMacPackage } from "./macos-sandbox.ts";
import {
  canonicalSource,
  eligibleRequest,
  selectProject,
  withStagedWorkspace
} from "./workspace.ts";

type Operation = { readonly project?: string } & (
  | { readonly kind: "verify" }
  | { readonly kind: "diagnostics"; readonly file: string }
);

interface Result extends Partial<Diagnostics> {
  readonly project?: string;
  readonly status: "passed" | "failed" | "unavailable" | "invalid_input";
  readonly output: string;
}

export type Check = (
  operation: Operation,
  signal: AbortSignal
) => Promise<Result>;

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
  await using identity =
    source === null
      ? await mkdtempDisposable(path.join(tmpdir(), "lean-sandbox-identity-"))
      : null;
  const namespace = await namespaceArgs(toolchain);
  if (identity !== null) {
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (uid === undefined || gid === undefined) {
      throw new Error("Linux requires numeric user and group IDs.");
    }
    // Lake checks the current account before spawning its own sandbox.
    const passwd = path.join(identity.path, "passwd");
    await writeFile(passwd, `lean:x:${uid}:${gid}:Lean:/home/lean:/bin/sh\n`, {
      mode: 0o600
    });
    namespace.push("--ro-bind", passwd, "/etc/passwd");
  }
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

export const runLean = async (
  operation: Operation,
  signal: AbortSignal,
  runtime: ReturnType<typeof installedRuntime>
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
  const toolchain = await selectToolchain(project, runtime);
  signal.throwIfAborted();
  if (typeof toolchain !== "string") {
    return toolchain;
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
