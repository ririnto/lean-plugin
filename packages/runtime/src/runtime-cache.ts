import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const missing = (error: unknown) => {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return;
  }
  throw error;
};

const privateDirectory = async (file: string) => {
  const entry = await lstat(file);
  assert.ok(
    entry.isDirectory() &&
      entry.uid === process.getuid?.() &&
      entry.mode % 0o100 === 0,
    "Use a private user-owned Lean cache directory."
  );
  return `${entry.dev}:${entry.ino}`;
};

const reserve = async (
  database: DatabaseSync,
  signal: AbortSignal
): Promise<void> => {
  signal.throwIfAborted();
  try {
    database.exec("BEGIN IMMEDIATE");
  } catch (error) {
    if (!(
      error instanceof Error &&
      "errcode" in error &&
      error.errcode === 5
    )) {
      throw error;
    }
    await delay(100, undefined, { signal });
    await reserve(database, signal);
  }
};

const inventory = (directory: string) => {
  const digest = createHash("sha256");
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((file) => !file.isDirectory())
    .map((file) =>
      path.relative(directory, path.join(file.parentPath, file.name))
    )
    .toSorted();
  for (const file of files) {
    if (file !== ".lean-cache") {
      const info = lstatSync(path.join(directory, file));
      digest.update(
        JSON.stringify([file, info.ino, info.mode, info.size, info.ctimeMs])
      );
    }
  }
  return digest.digest("hex");
};

const available = async (directory: string) => {
  const entries = await readdir(directory, { withFileTypes: true });
  const candidates = entries.filter(
    (entry) =>
      entry.isDirectory() &&
      /^(?:extract|sysroot)-[a-zA-Z0-9]{6}$/u.test(entry.name)
  );
  const valid = await Array.fromAsync(candidates, async (entry) => {
    const root = path.join(directory, entry.name);
    const identity = await privateDirectory(root);
    const file = path.join(root, ".lean-cache");
    const marker = await lstat(file).catch(missing);
    if (!marker || !marker.isFile() || marker.size > 128) {
      return null;
    }
    const receipt = await readFile(file, "utf-8");
    const [owner, expected] = receipt.split("\n");
    if (owner !== identity) {
      return null;
    }
    if (entry.name.startsWith("sysroot-")) {
      return expected === inventory(root) ? root : null;
    }
    await rm(root, { recursive: true });
    return null;
  });
  return valid.find((root) => root !== null);
};

export const cachedRoot = async (
  key: string,
  signal: AbortSignal,
  restore: (stage: string) => Promise<void>
) => {
  const home = homedir();
  assert.ok(path.isAbsolute(home) && home !== "/");
  const base =
    process.env.XDG_CACHE_HOME ??
    path.join(
      home,
      process.platform === "darwin" ? "Library/Caches" : ".cache"
    );
  assert.ok(path.isAbsolute(base));
  const parent = path.join(base, "lean-plugin");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await privateDirectory(parent);
  const directory = path.join(await realpath(parent), key);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await privateDirectory(directory);
  const file = path.join(directory, "prepare.sqlite");
  const existing = await lstat(file).catch(missing);
  if (existing) {
    assert.ok(
      existing.isFile() &&
        existing.uid === process.getuid?.() &&
        existing.nlink === 1 &&
        existing.size === 0
    );
  }
  using database = new DatabaseSync(file);
  await reserve(
    database,
    AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  );
  const current = await available(directory);
  if (current !== undefined) {
    return current;
  }
  signal.throwIfAborted();
  const stage = await mkdtemp(path.join(directory, "extract-"));
  try {
    const identity = await privateDirectory(stage);
    const marker = path.join(stage, ".lean-cache");
    await writeFile(marker, identity, { flag: "wx", mode: 0o600 });
    await restore(stage);
    signal.throwIfAborted();
    const receipt = path.join(stage, ".lean-cache.ready");
    await writeFile(receipt, `${identity}\n${inventory(stage)}`, {
      flag: "wx",
      mode: 0o600
    });
    await rename(receipt, marker);
    const ready = path.join(
      directory,
      `sysroot-${path.basename(stage).slice("extract-".length)}`
    );
    signal.throwIfAborted();
    await rename(stage, ready);
    return ready;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
};
