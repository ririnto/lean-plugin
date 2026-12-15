import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod/v4";

import { hostPlatform, leanVersion, runtimeVersion } from "./lean-version.ts";
import { approvedToolchain, pluginData } from "./workspace.ts";

export const packageInfo = z
  .object({
    name: z.string(),
    version: z.string(),
    optionalDependencies: z.record(z.string(), z.string()).optional()
  })
  .parse(
    JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf-8")
    )
  );

const bundledToolchain = async () => {
  if (
    !hostPlatform ||
    packageInfo.optionalDependencies?.[hostPlatform.name] !== runtimeVersion
  ) {
    return null;
  }
  const { name, os, cpu } = hostPlatform;
  const manifest = fileURLToPath(import.meta.resolve(`${name}/package.json`));
  z.object({
    name: z.literal(name),
    version: z.literal(runtimeVersion),
    os: z.tuple([z.literal(os)]),
    cpu: z.tuple([z.literal(cpu)]),
    libc:
      os === "linux" ? z.tuple([z.literal("glibc")]) : z.undefined().optional()
  }).parse(JSON.parse(await readFile(manifest, "utf-8")));
  const root = await realpath(path.dirname(manifest));
  await Promise.all(
    [
      "bin/leanchecker",
      "bin/leanexport",
      "bin/leanir",
      "lib/lean/Init.olean",
      "lib/lean/Lean.olean",
      "lib/lean/Lake.olean",
      "lib/lean/Std.olean"
    ].map(async (entry) => {
      const file = path.join(root, entry);
      const info = await stat(file);
      if (
        !info.isFile() ||
        info.size === 0 ||
        (await realpath(file)) !== file
      ) {
        throw new Error(`Invalid Lean runtime file ${entry}`);
      }
      await access(
        file,
        entry.startsWith("bin/") ? constants.X_OK : constants.R_OK
      );
    })
  );
  return root;
};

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
  project: string
): Promise<string | { status: "unavailable"; output: string }> => {
  const { LEAN_SYSROOT } = process.env;
  const bundled =
    LEAN_SYSROOT === undefined &&
    packageInfo.optionalDependencies !== undefined;
  const directory =
    LEAN_SYSROOT ??
    (bundled
      ? await bundledToolchain().catch(() => null)
      : await managedToolchain());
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
          ? `Missing or invalid ${hostPlatform.name}@${runtimeVersion}. Install ${packageInfo.name} with optional dependencies outside the Lake project.`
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
