import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";

import { runCommand } from "./install.ts";
import { stagePaths } from "./staging.ts";

const readProcessFile = async (filename: string) => {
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

const readTaskChildren = async (pid: number) => {
  const contents = await readProcessFile(`/proc/${pid}/task/${pid}/children`);
  return contents.trim().split(/\s+/u).filter(Boolean).map(Number);
};

const childLookup = async () => {
  if (existsSync(`/proc/self/task/${process.pid}/children`)) {
    return readTaskChildren;
  }
  const { stdout } = await runCommand("ps", ["-eo", "ppid=,pid="]);
  const children = new Map<number, number[]>();
  for (const line of stdout.trim().split("\n")) {
    const [parent, id] = line.trim().split(/\s+/u).map(Number);
    if (parent !== undefined && id !== undefined) {
      const siblings = children.get(parent) ?? [];
      siblings.push(id);
      children.set(parent, siblings);
    }
  }
  return (pid: number) => children.get(pid) ?? [];
};

type ChildLookup = Awaited<ReturnType<typeof childLookup>>;

const descendantIds = async (
  pid: number,
  lookup: ChildLookup
): Promise<number[]> => {
  const children = await lookup(pid);
  const descendants = await Promise.all(
    children.map(async (child) => await descendantIds(child, lookup))
  );
  return [children, ...descendants].flat();
};

export const ownedDescendantIds = async (pid: number) =>
  await descendantIds(pid, await childLookup());

export const waitFor = async <T>(
  context: TestContext,
  probe: () => T | null | Promise<T | null>,
  description: string,
  until = performance.now() + 5000
): Promise<T> => {
  const pending = new Error(`Timed out waiting for ${description}.`);
  let expired = false;
  const result = await context
    .waitFor(
      async () => {
        try {
          const value = await probe();
          if (value !== null) {
            return { value };
          }
        } catch (error) {
          return { error };
        }
        if (expired) {
          return { error: pending };
        }
        throw pending;
      },
      { interval: 10, timeout: Math.max(0, until - performance.now()) }
    )
    .catch((error: unknown) => {
      expired = true;
      if (
        error instanceof Error &&
        (error.cause === pending ||
          (error.cause === undefined &&
            error.message === "waitFor() timed out"))
      ) {
        throw pending;
      }
      throw error;
    });
  if ("error" in result) {
    throw result.error;
  }
  return result.value;
};

export const waitForProcessExit = async (context: TestContext, pid: number) => {
  await assert.rejects(
    waitFor(
      context,
      () => {
        process.kill(pid, 0);
        return null;
      },
      `process ${pid} to exit`
    ),
    { code: "ESRCH" }
  );
};

const processState = async (id: number) => {
  const stat = await readProcessFile(`/proc/${id}/stat`);
  const [state, parent, ...fields] = stat
    .slice(stat.lastIndexOf(")") + 2)
    .split(" ");
  return { parent: Number(parent), started: fields[17], exited: state === "Z" };
};

export interface OwnedProcess {
  id: number;
  started: string;
  command: string;
}

export const processCommand = async (id: number) =>
  await readProcessFile(`/proc/${id}/cmdline`);

const ownedDescendants = async (
  pid: number,
  readOwnedChildren: ChildLookup
): Promise<OwnedProcess[]> => {
  const children = await readOwnedChildren(pid);
  const branches = await Promise.all(
    children.map(async (id) => {
      const { parent, started, exited } = await processState(id);
      if (parent !== pid || started === undefined || exited) {
        return [];
      }
      const command = await processCommand(id);
      const current = await processState(id);
      return current.started === started && current.parent === pid
        ? [
            { id, started, command },
            ...(await ownedDescendants(id, readOwnedChildren))
          ]
        : [];
    })
  );
  return branches.flat();
};

export const processEnded = async ({ id, started }: OwnedProcess) => {
  const state = await processState(id);
  return state.started !== started || state.exited;
};

export const processesEnded = async (processes: OwnedProcess[]) => {
  const ended = await Promise.all(
    processes.map(
      async (process) =>
        (await processEnded(process)) &&
        (process.command === "" ||
          (await processCommand(process.id)) !== process.command)
    )
  );
  return ended.every(Boolean);
};

export const waitForProcesses = async (
  context: TestContext,
  processes: OwnedProcess[]
) =>
  await waitFor(
    context,
    async () => ((await processesEnded(processes)) ? true : null),
    "owned toolchain processes to exit"
  );

export const observeStage = async (staging: string, pid: number) => {
  const lookup = await childLookup();
  const [stages, processes] = await Promise.all([
    stagePaths(staging),
    ownedDescendants(pid, lookup)
  ]);
  return { stages, processes };
};
