import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const missing = (error: unknown) => {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return;
  }
  throw error;
};

const owned = async (file: string) => {
  const entry = await lstat(file).catch(missing);
  if (!entry) {
    return false;
  }
  assert.ok(
    entry.isDirectory() &&
      entry.uid === process.getuid?.() &&
      entry.mode % 0o100 === 0,
    "Use a private user-owned Lean cache directory."
  );
  return true;
};

const acquire = async (file: string) => {
  try {
    await symlink(String(process.pid), file);
    return true;
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      error.code === "EEXIST"
    )) {
      throw error;
    }
  }
  const owner = await readlink(file).catch(missing);
  if (owner !== undefined) {
    assert.match(owner, /^[1-9]\d*$/u);
    try {
      process.kill(Number(owner), 0);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") {
        return null;
      }
      throw error;
    }
  }
  return false;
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
  const directory = path.join(base, "lean-plugin");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  assert.ok(await owned(directory));
  const target = path.join(await realpath(directory), key);
  const waitForCache = async (attempt: number): Promise<string> => {
    if (await owned(target)) {
      return target;
    }
    signal.throwIfAborted();
    const lock = `${target}.${attempt}.lock`;
    const acquired = await acquire(lock);
    if (acquired === null) {
      return await waitForCache(attempt + 1);
    }
    if (acquired) {
      try {
        if (!(await owned(target))) {
          const stage = await mkdtemp(`${target}.extract-`);
          try {
            await restore(stage);
            signal.throwIfAborted();
            await rename(stage, target);
          } catch (error) {
            await rm(stage, { recursive: true, force: true });
            throw error;
          }
        }
      } finally {
        await unlink(lock);
      }
      return target;
    }
    await delay(200, undefined, { signal });
    return await waitForCache(attempt);
  };
  return await waitForCache(0);
};
