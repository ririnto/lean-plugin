import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { observeStage, waitForProcesses } from "./shutdown.test.ts";
import { waitFor } from "./support/process.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import {
  prepareInstalledProject,
  stagePaths,
  writeToolchain
} from "./support/staging.ts";

await test(
  "MCP cancellation stops a running or preparing Lean check",
  {
    skip: process.platform === "darwin" ? false : sandboxSkip(),
    timeout: 35_000
  },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const sources = {
      "Cancel.lean": "def cancelled := 1\n",
      "Control.lean": "def control := 2\n"
    };
    const fixture = await prepareInstalledProject(
      cleanup,
      "/tmp/lean-cancellation-",
      sources
    );
    const { project, staging } = fixture;
    const toolchain = await writeToolchain(
      path.join(fixture.root, "toolchain"),
      `#!/bin/sh
set -eu
case "$1:$2" in
  lean:*/Cancel.lean)
    sh -c 'sleep 60 & wait' lean-cancellation-descendant &
    echo "$!" > active
    wait ;;
  lean:*/Control.lean) cat "$2" ;;
  *) exit 1 ;;
esac
`
    );
    const trace: string[] = [];
    const { child, diagnostics } = await fixture.start(
      cleanup,
      toolchain,
      {
        name: "lean-cancellation-test",
        onStderr: (chunk) => {
          trace.push(chunk.toString("utf-8"));
        }
      },
      { staged: true, env: { LEAN_PLUGIN_TRACE: "1" } }
    );
    const { pid } = child;
    assert.ok(pid !== undefined);
    const cancelCheck = async <T>(file: string, ready: () => Promise<T>) => {
      const controller = new AbortController();
      const request = diagnostics(file, 15_000, controller.signal);
      const rejected = assert.rejects(request, /cancel staged check/u);
      const outcome = Promise.allSettled([rejected]);
      const reason = new Error("cancel staged check");
      try {
        const prepared = await ready();
        controller.abort(reason);
        await rejected;
        await waitFor(async () => {
          const entries = await readdir(staging);
          return entries.length === 0 ? true : null;
        }, "stage cleanup");
        await fixture.assertSources();
        return prepared;
      } finally {
        controller.abort(reason);
        await outcome;
      }
    };
    const markers = ["/toolchain/bin/lake", "lean-cancellation-descendant"];
    const running = async () => {
      const {
        stages: [stage],
        processes
      } = await observeStage(fixture.staging, pid);
      return stage !== undefined &&
        existsSync(path.join(stage, "project", "active")) &&
        markers.every((part) =>
          processes.some(({ command }) => command.includes(part))
        ) &&
        processes.some(({ command }) => command === "sleep\u000060\u0000")
        ? processes.filter(({ command }) => command !== "")
        : null;
    };
    if (process.platform === "darwin") {
      const background = await cancelCheck(
        "Cancel.lean",
        async () =>
          await waitFor(async () => {
            const [stage] = await stagePaths(staging);
            if (stage === undefined) {
              return null;
            }
            const marker = path.join(stage, "project", "active");
            if (!existsSync(marker)) {
              return null;
            }
            const id = Number(await readFile(marker, "utf-8"));
            return Number.isSafeInteger(id) && id > 1 ? id : null;
          }, "native diagnostics background process")
      );
      await waitFor(() => {
        try {
          process.kill(background, 0);
          return null;
        } catch (error) {
          assert.ok(
            error instanceof Error && "code" in error && error.code === "ESRCH"
          );
          return true;
        }
      }, "cancelled native diagnostics to exit");
    } else {
      const owned = await cancelCheck(
        "Cancel.lean",
        async () =>
          await waitFor(running, "Lake and its descendants in the stage")
      );
      await waitForProcesses(owned);
    }
    await fixture.assertSources();
    await fixture.assertStagesEmpty();

    const control = await diagnostics("Control.lean", 10_000);
    assert.deepEqual(control.structuredContent, {
      status: "passed",
      output: "def control := 2"
    });

    const bulk = path.join(project, "bulk");
    await mkdir(bulk);
    const entries = 1500;
    await Promise.all(
      Array.from({ length: entries }, async (_, index) => {
        await writeFile(path.join(bulk, `${index}.txt`), "");
      })
    );
    trace.length = 0;
    const cancelledStage = await cancelCheck(
      "Control.lean",
      async () =>
        await waitFor(async () => {
          const [stage] = await stagePaths(staging);
          if (stage === undefined) {
            return null;
          }
          const copy = path.join(stage, "project", "bulk");
          const { length: count } = existsSync(copy) ? await readdir(copy) : [];
          return count > 0 && count < entries ? stage : null;
        }, "a partial workspace copy")
    );
    await delay(50);
    assert.ok(!existsSync(cancelledStage));
    await fixture.assertStagesEmpty();
    assert.doesNotMatch(trace.join(""), /lake diagnostics started/u);
    await fixture.assertSources();
  }
);
