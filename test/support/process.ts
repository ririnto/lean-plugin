import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const readProcessFile = async (filename: string) => {
  try {
    return await readFile(filename, "utf-8");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ESRCH")
    ) {
      return "";
    }
    throw error;
  }
};

export const readOwnedChildren = async (pid: number) => {
  const contents = await readProcessFile(`/proc/${pid}/task/${pid}/children`);
  return contents.trim().split(/\s+/u).filter(Boolean).map(Number);
};

export const ownedDescendantIds = async (pid: number): Promise<number[]> => {
  const children = await readOwnedChildren(pid);
  const descendants = await Promise.all(children.map(ownedDescendantIds));
  return [children, ...descendants].flat();
};

export const waitFor = async <T>(
  probe: () => T | null | Promise<T | null>,
  description: string,
  until = performance.now() + 5000
): Promise<T> => {
  const result = await probe();
  if (result === null && performance.now() >= until) {
    throw new Error(`Timed out waiting for ${description}.`);
  }
  if (result === null) {
    await delay(10);
  }
  return result ?? (await waitFor(probe, description, until));
};
