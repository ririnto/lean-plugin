import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod/v4";

import {
  hostPlatform,
  runtimeAlias,
  runtimeDependencies,
  runtimePackage,
  leanVersion,
  runtimeVersion
} from "../../runtime/src/lean-version.ts";
import type { installedRuntime } from "./installed-runtime.ts";
import { approvedToolchain, pluginData } from "./workspace.ts";

const packageSchema = z.object({
  name: z.string(),
  version: z.string(),
  dependencies: z.record(z.string(), z.string()).optional()
});

let info: Promise<z.infer<typeof packageSchema>> | undefined;
export const packageInfo = async () => {
  info ??= readFile(
    new URL("../../../../package.json", import.meta.url),
    "utf-8"
  ).then((data) => packageSchema.parse(JSON.parse(data)));
  return await info;
};

export const loadRuntime = async () => await import("lean-plugin-runtime");

const managedToolchain = async () => {
  const base = pluginData ?? homedir();
  if (!path.isAbsolute(base) || !hostPlatform) {
    return null;
  }
  const root = await realpath(base).catch(() => null);
  return root === null ||
    (pluginData !== undefined && (root === "/" || root !== pluginData))
    ? null
    : path.join(
        pluginData ?? path.join(root, ".local/share/lean-plugin"),
        hostPlatform.release
      );
};

export const selectToolchain = async (
  project: string,
  runtime: ReturnType<typeof installedRuntime>
): Promise<string | { status: "unavailable"; output: string }> => {
  const { LEAN_SYSROOT } = process.env;
  const { dependencies } = await packageInfo();
  const bundled =
    LEAN_SYSROOT === undefined && dependencies?.[runtimeAlias] !== undefined;
  let directory: string | null;
  if (LEAN_SYSROOT !== undefined) {
    directory = LEAN_SYSROOT;
  } else if (bundled) {
    directory =
      hostPlatform &&
      dependencies?.[runtimeAlias] === runtimeDependencies[runtimeAlias]
        ? await runtime.open(project).catch(() => null)
        : null;
  } else {
    directory = await managedToolchain();
  }
  const toolchain =
    directory !== null && path.isAbsolute(directory)
      ? await approvedToolchain(project, directory).catch(() => null)
      : null;
  if (
    toolchain === null ||
    (LEAN_SYSROOT === undefined && toolchain !== directory)
  ) {
    if (bundled) {
      return {
        status: "unavailable",
        output: hostPlatform
          ? `Could not prepare ${hostPlatform.name}@${runtimeVersion} with ${runtimePackage.name}. Check optional dependencies outside the Lake project, the OS sandbox and temporary disk space.`
          : "Bundled Lean requires macOS or glibc Linux on x64 or arm64."
      };
    }
    return {
      status: "unavailable",
      output:
        LEAN_SYSROOT === undefined
          ? `Managed Lean ${leanVersion} requires a canonical release directory under ${pluginData === undefined ? "~/.local/share/lean-plugin" : "PLUGIN_DATA"} outside the project.`
          : "Set LEAN_SYSROOT to the absolute path of the unpacked Lean toolchain."
    };
  }
  return toolchain;
};
