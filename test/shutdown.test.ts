import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  ownedDescendantIds,
  readOwnedChildren,
  readProcessFile,
  waitFor
} from "./support/process.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import {
  prepareInstalledProject,
  stagePaths,
  writeToolchain
} from "./support/staging.ts";

const processState = async (id: number) => {
  const stat = await readProcessFile(`/proc/${id}/stat`);
  const [state, parent, ...fields] = stat
    .slice(stat.lastIndexOf(")") + 2)
    .split(" ");
  return { parent: Number(parent), started: fields[17], exited: state === "Z" };
};

interface OwnedProcess {
  id: number;
  started: string;
  command: string;
}

export const processCommand = async (id: number) =>
  await readProcessFile(`/proc/${id}/cmdline`);

const ownedDescendants = async (pid: number): Promise<OwnedProcess[]> => {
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
        ? [{ id, started, command }, ...(await ownedDescendants(id))]
        : [];
    })
  );
  return branches.flat();
};

export const processEnded = async ({ id, started }: OwnedProcess) => {
  const state = await processState(id);
  return state.started !== started || state.exited;
};

const processesEnded = async (processes: OwnedProcess[]) => {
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

export const waitForProcesses = async (processes: OwnedProcess[]) =>
  await waitFor(
    async () => ((await processesEnded(processes)) ? true : null),
    "owned toolchain processes to exit"
  );

export const observeStage = async (staging: string, pid: number) => {
  const [stages, processes] = await Promise.all([
    stagePaths(staging),
    ownedDescendants(pid)
  ]);
  return { stages, processes };
};

const scenarios = [
  ["EOF", 0, 2],
  ["SIGTERM", 143, 2],
  ["SIGINT", 130, 2],
  ["SIGHUP", 129, 2],
  ["readiness timeout", 0, 1],
  ["completed check", 0, 0]
] as const;
const limit = 60_000;
const isActive = (stage: string) =>
  existsSync(path.join(stage, "project", "active"));

const source = "example : True := trivial\n";
const activeFiles = ["First.lean", "Second.lean"];
const skip = import.meta.main ? sandboxSkip() : true;
await using cleanup = new AsyncDisposableStack();
const fixture =
  skip === false
    ? await prepareInstalledProject(cleanup, "/tmp/lean-lifecycle-", {
        "First.lean": source,
        "Second.lean": source,
        "Control.lean": source,
        "Fixture.lean": source
      })
    : null;

const runRows = async <Row extends readonly [string, ...unknown[]]>(
  context: TestContext,
  rows: readonly Row[],
  run: (row: Row) => Promise<void>
) => {
  await Promise.all(
    rows.map(async (row) => {
      await context.test(row[0], { skip }, async () => {
        await run(row);
      });
    })
  );
};

const runShutdown = async (context: TestContext) => {
  const toolchain =
    fixture &&
    (await writeToolchain(
      path.join(fixture.root, "toolchain"),
      `#!/bin/sh
set -eu
case "$1:$2" in
  lean:/project/Control.lean) printf 'control completed\\n' ;;
  lean:/project/First.lean|lean:/project/Second.lean)
    printf 'running\\n' > active
    sleep 60
    ;;
  *) exit 1 ;;
esac
`
    ));
  await runRows(context, scenarios, async ([action, code, count]) => {
    assert.ok(fixture && toolchain !== null);
    const watched = new Map<string, OwnedProcess>();
    await using server = new AsyncDisposableStack();
    server.defer(async () => {
      await waitForProcesses([...watched.values()]);
      await fixture.assertStagesEmpty();
    });
    const { child, diagnostics, expectExit } = await fixture.start(
      server,
      toolchain,
      { name: "lean-shutdown-test", killWait: limit },
      { staged: true }
    );
    const { pid } = child;
    assert.ok(pid !== undefined);
    const remember = async () => {
      const snapshot = await observeStage(fixture.staging, pid);
      for (const owned of snapshot.processes) {
        watched.set(`${owned.id}:${owned.started}`, owned);
      }
      return snapshot;
    };
    server.defer(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        await remember();
      }
    });
    const ready = async (expected: number) => {
      const { stages, processes } = await remember();
      const sleepers = processes.filter(
        ({ command }) => command === "sleep\u000060\u0000"
      );
      return sleepers.length === expected &&
        stages.length === expected &&
        stages.every(isActive)
        ? true
        : null;
    };
    const outcomes = Promise.allSettled(
      activeFiles
        .slice(0, count)
        .map(async (file) => await diagnostics(file, 12_000))
    );
    if (count > 0) {
      await waitFor(
        async () => await ready(count),
        "all requested checks to start"
      );
    } else {
      const result = await diagnostics("Control.lean", 12_000);
      assert.deepEqual(result.structuredContent, {
        status: "passed",
        output: "control completed"
      });
      assert.notEqual(result.isError, true);
      assert.equal(child.exitCode, null);
      await fixture.assertStagesEmpty();
    }
    if (action === "readiness timeout") {
      await assert.rejects(
        waitFor(
          async () => await ready(2),
          "two running checks",
          performance.now() + 250
        ),
        new Error("Timed out waiting for two running checks.")
      );
      await server.disposeAsync();
    } else if (action === "EOF" || action === "completed check") {
      child.stdin.end();
    } else {
      assert.ok(child.kill(action));
    }
    await expectExit(code);
    await fixture.assertStagesEmpty();
    for (const outcome of await outcomes) {
      assert.equal(outcome.status, "rejected");
      assert.ok(outcome.reason instanceof Error);
      assert.match(outcome.reason.message, /Connection closed/u);
    }
  });
};
const cases = [
  ["lean version", 5, 20],
  ["lake diagnostics", 120, 150],
  ["control", 0, 0]
] as const;

const timeoutLimit = 175_000;
const runTimeout = async (
  [phase, seconds, sleep]: (typeof cases)[number],
  deadline: number
) => {
  assert.ok(fixture);
  const probe = phase === "lean version";
  const toolchain = await writeToolchain(
    path.join(fixture.root, phase),
    seconds > 0 && !probe
      ? `#!/bin/sh\ntouch active\nsleep ${sleep}\n`
      : "#!/bin/sh\nprintf 'diagnostics completed\\n'\n",
    probe ? `#!/bin/sh\nsleep ${sleep}\n` : undefined
  );
  await using server = new AsyncDisposableStack();
  const { child, diagnostics, expectExit } = await fixture.start(
    server,
    toolchain,
    { name: "lean-timeout-feedback-test", cleanExit: true },
    { staged: true }
  );
  const { pid } = child;
  assert.ok(pid !== undefined);
  const started = performance.now();
  const result = diagnostics("Fixture.lean", seconds * 1000 + 12_000);
  const outcomes = Promise.allSettled([result]);
  let processes: OwnedProcess[] = [];
  if (seconds !== 0) {
    const sleepCommand = `sleep\u0000${sleep}\u0000`;
    try {
      processes = await waitFor(
        async () => {
          const { processes: owned, stages } = await observeStage(
            fixture.staging,
            pid
          );
          const inPhase = probe ? stages.length === 0 : stages.some(isActive);
          return inPhase &&
            owned.some(({ command }) => command === sleepCommand)
            ? owned
            : null;
        },
        phase,
        performance.now() + 4000
      );
    } catch (error) {
      await server.disposeAsync();
      await outcomes;
      throw error;
    }
  }
  const response = await result;
  assert.deepEqual(response.structuredContent, {
    status: seconds === 0 ? "passed" : "unavailable",
    output:
      seconds === 0
        ? "diagnostics completed"
        : `${phase} timed out after ${seconds} seconds.`
  });
  assert.equal(response.isError === true, seconds !== 0);
  assert.ok(performance.now() - started >= seconds * 1000);
  await fixture.assertStagesEmpty();
  const cleanupDeadline = Math.min(deadline, performance.now() + 5000);
  await waitFor(
    async () => {
      const remaining = await ownedDescendantIds(pid);
      const ended = await processesEnded(processes);
      return remaining.length === 0 &&
        ended &&
        performance.now() < cleanupDeadline
        ? true
        : null;
    },
    "the owned toolchain processes to be reaped",
    cleanupDeadline
  );
  child.stdin.end();
  await expectExit(0);
};

if (import.meta.main) {
  await test(
    "the installed verifier drains checks before server shutdown",
    { timeout: limit },
    runShutdown
  );
  await test(
    "installed verifier timeouts",
    { timeout: timeoutLimit },
    async (context) => {
      const deadline = performance.now() + timeoutLimit;
      await runRows(context, cases, async (row) => {
        await runTimeout(row, deadline);
      });
    }
  );
}
