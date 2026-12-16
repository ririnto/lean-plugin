import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  cp,
  lstat,
  mkdtemp,
  open,
  realpath,
  rm,
  stat
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const pluginData =
  process.env.PLUGIN_ROOT === undefined ? undefined : process.env.PLUGIN_DATA;
const defaultProject = process.env.LEAN_PLUGIN_PROJECT ?? process.cwd();
const allowSelection =
  process.env.LEAN_PLUGIN_PROJECT === undefined &&
  process.env.LEAN_PLUGIN_ALLOW_PROJECT_SELECTION === "1";
const original = path.isAbsolute(defaultProject)
  ? stat(defaultProject).catch(() => null)
  : null;

const nestedPath = (root: string, descendant: string) => {
  const child = path.relative(root, descendant);
  return (
    child !== "" &&
    child !== ".." &&
    !child.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(child)
  );
};

export const eligibleRequest = (file: string) =>
  !path.isAbsolute(file) &&
  file.endsWith(".lean") &&
  !file.includes("\0") &&
  !file
    .split(process.platform === "win32" ? /[/\\]/u : path.sep)
    .includes("..");

const usesOrdinaryComponents = async (
  parent: string,
  [entry, ...rest]: string[]
): Promise<boolean> => {
  if (entry === undefined) {
    return true;
  }
  const current = path.join(parent, entry);
  return (
    !(await lstat(current).then((info) => info.isSymbolicLink())) &&
    (await usesOrdinaryComponents(current, rest))
  );
};

export const canonicalSource = async (project: string, file: string) => {
  const source = path.join(project, file);
  try {
    if (
      nestedPath(project, source) &&
      (await usesOrdinaryComponents(
        project,
        path.relative(project, source).split(path.sep)
      ))
    ) {
      const canonical = await realpath(source);
      if (canonical === source) {
        return (await stat(canonical).then((info) => info.isFile()))
          ? `/project/${path.relative(project, canonical)}`
          : null;
      }
    }
  } catch {
    return null;
  }
  return null;
};

const outsidePlugin = async (project: string) => {
  if (process.env.PLUGIN_ROOT !== undefined) {
    const plugin = await realpath(process.env.PLUGIN_ROOT);
    if (project === plugin || nestedPath(plugin, project)) {
      return false;
    }
  }
  if (pluginData !== undefined && path.isAbsolute(pluginData)) {
    const data = await realpath(pluginData).catch(() =>
      path.resolve(pluginData)
    );
    if (
      project === data ||
      nestedPath(data, project) ||
      nestedPath(project, data)
    ) {
      return false;
    }
  }
  return true;
};

export const selectProject = async (requested?: string) => {
  const selected = requested ?? defaultProject;
  if (!path.isAbsolute(selected) || selected.split(path.sep).includes("..")) {
    return null;
  }
  const project = await realpath(selected);
  if (project === "/") {
    return null;
  }
  const current = await lstat(path.resolve(selected));
  if (!current.isDirectory()) {
    return null;
  }
  if (requested === undefined || !allowSelection) {
    const initial = await original;
    if (
      !initial ||
      current.dev !== initial.dev ||
      current.ino !== initial.ino ||
      project !== (await realpath(defaultProject))
    ) {
      return null;
    }
  }
  const home = homedir();
  if (project === (await realpath(home).catch(() => home))) {
    return null;
  }
  if (!(await outsidePlugin(project))) {
    return null;
  }
  const configs = await Promise.all(
    ["lakefile.lean", "lakefile.toml"].map(async (name) => {
      try {
        const entry = await lstat(path.join(project, name));
        return entry.isFile();
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          return null;
        }
        throw error;
      }
    })
  );
  return configs.includes(true) && !configs.includes(false) ? project : null;
};

export const separateFromProject = (project: string, toolchain: string) => {
  if (
    toolchain === "/" ||
    project === toolchain ||
    nestedPath(project, toolchain) ||
    nestedPath(toolchain, project)
  ) {
    throw new Error(
      "Project and toolchain must be separate, dedicated directories."
    );
  }
};

export const approvedToolchain = async (
  project: string,
  toolchainInput: string
) => {
  const toolchain = await realpath(toolchainInput);
  separateFromProject(project, toolchain);
  await Promise.all(
    ["lean", "lake"].map(async (name) => {
      const filename = path.join(toolchain, "bin", name);
      const info = await stat(filename);
      if (process.platform === "darwin") {
        await access(filename, constants.X_OK);
      }
      if ((await realpath(filename)) !== filename || !info.isFile()) {
        throw new Error(
          "Use an unpacked official Lean release, not executable symlinks or elan shims."
        );
      }
    })
  );
  return toolchain;
};

export const withStagedWorkspace = async <T>(
  { project, source }: { project: string; source: string | null },
  signal: AbortSignal,
  use: (workspace: { copy: string; digest: string | null }) => Promise<T>
): Promise<T | null> => {
  signal.throwIfAborted();
  const staging = await mkdtemp("/tmp/lean-plugin-");
  try {
    const copy = path.join(await realpath(staging), "project");
    await cp(project, copy, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
      filter: async (entry, destination) => {
        signal.throwIfAborted();
        if (path.relative(project, entry).split(path.sep).includes(".git")) {
          return false;
        }
        // cp merges directories by default, even with errorOnExist.
        if (
          process.platform === "darwin" &&
          (await lstat(destination).catch((error: unknown) => {
            if (
              error instanceof Error &&
              "code" in error &&
              error.code === "ENOENT"
            ) {
              return null;
            }
            throw error;
          }))
        ) {
          throw new Error("Workspace names collide on the staging filesystem.");
        }
        return true;
      }
    });
    let digest: string | null = null;
    if (source !== null) {
      const relative = path.relative("/project", source);
      if ((await canonicalSource(copy, relative)) !== source) {
        return null;
      }
      if (process.env.LEAN_PLUGIN_DIAGNOSTICS_SHA256 === "1") {
        try {
          signal.throwIfAborted();
          await using file = await open(
            path.join(copy, relative),
            constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK
          );
          const info = await file.stat();
          if (info.isFile()) {
            const hash = createHash("sha256");
            const stream =
              info.size === 0
                ? null
                : file.createReadStream({
                    autoClose: false,
                    end: info.size - 1,
                    signal
                  });
            for await (const chunk of stream ?? []) {
              if (!Buffer.isBuffer(chunk)) {
                throw new TypeError(
                  "Expected bytes from the staged source file."
                );
              }
              hash.update(chunk);
            }
            if ((stream?.bytesRead ?? 0) === info.size) {
              digest = hash.digest("hex");
            }
          }
        } catch {
          signal.throwIfAborted();
          digest = null;
        }
      }
    }
    return await use({ copy, digest });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
};
