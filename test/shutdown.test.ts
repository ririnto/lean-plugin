import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { OwnedProcess } from "./support/process.ts";
import {
  observeStage,
  ownedDescendantIds,
  processesEnded,
  waitFor,
  waitForProcesses
} from "./support/process.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { prepareInstalledProject, writeToolchain } from "./support/staging.ts";

await test("readiness timeout names the check while its first probe is pending", async (context) => {
  const probe = Promise.withResolvers<null>();
  try {
    await assert.rejects(
      waitFor(
        context,
        async () => await probe.promise,
        "readiness",
        performance.now() + 50
      ),
      new Error("Timed out waiting for readiness.")
    );
  } finally {
    probe.resolve(null);
  }
});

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
const skip = sandboxSkip();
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
  run: (row: Row, subtest: TestContext) => Promise<void>
) => {
  await Promise.all(
    rows.map(async (row) => {
      await context.test(row[0], { skip }, async (subtest) => {
        await run(row, subtest);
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
  await runRows(context, scenarios, async ([action, code, count], subtest) => {
    assert.ok(fixture && toolchain !== null);
    const watched = new Map<string, OwnedProcess>();
    await using server = new AsyncDisposableStack();
    server.defer(async () => {
      await waitForProcesses(subtest, [...watched.values()]);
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
        subtest,
        async () => await ready(count),
        "all requested checks to start"
      );
    } else {
      const result = await diagnostics("Control.lean", 12_000);
      assert.deepEqual(result.structuredContent, {
        project: fixture.project,
        status: "passed",
        diagnostics: [],
        diagnosticsTruncated: false,
        output: "control completed"
      });
      assert.notEqual(result.isError, true);
      assert.equal(child.exitCode, null);
      await fixture.assertStagesEmpty();
    }
    if (action === "readiness timeout") {
      await assert.rejects(
        waitFor(
          subtest,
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
  context: TestContext,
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
        context,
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
  assert.deepEqual(
    response.structuredContent,
    seconds === 0
      ? {
          project: fixture.project,
          status: "passed",
          diagnostics: [],
          diagnosticsTruncated: false,
          output: "diagnostics completed"
        }
      : {
          project: fixture.project,
          status: "unavailable",
          output: `${phase} timed out after ${seconds} seconds.`
        }
  );
  assert.equal(response.isError === true, seconds !== 0);
  assert.ok(performance.now() - started >= seconds * 1000);
  await fixture.assertStagesEmpty();
  const cleanupDeadline = Math.min(deadline, performance.now() + 5000);
  await waitFor(
    context,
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
    await runRows(context, cases, async (row, subtest) => {
      await runTimeout(subtest, row, deadline);
    });
  }
);
