import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";

import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";

import { connectSpawnedClient } from "./support/mcp.ts";
import {
  observeStage,
  processCommand,
  processEnded,
  waitFor
} from "./support/process.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { prepareInstalledProject, writeToolchain } from "./support/staging.ts";

const readyPath = (stage: string, file: string) =>
  path.join(stage, "project", `${file}.ready`);

const runOverlappingDiagnostics = async (
  context: TestContext,
  cancel: boolean
) => {
  await using cleanup = new AsyncDisposableStack();
  const sources = {
    "First.lean": "def first := 1\n",
    "Second.lean": "def second := 2\n"
  };
  const fixture = await prepareInstalledProject(
    cleanup,
    "/tmp/concurrent-checks-",
    sources
  );
  const lake = `#!/bin/sh
set -eu
[ "$#" -eq 4 ] && [ "$1:$3:$4" = lean:--:--json ] || exit 1
case "$2" in
/project/First.lean|/project/Second.lean) ;;
*) exit 1 ;;
esac
touch "\${2##*/}.ready"
remaining=250
while [ ! -f release ] && [ "$remaining" -gt 0 ]; do
sleep 0.1
remaining=$((remaining - 1))
done
[ -f release ] || exit 1
cat "$2"
`;
  const interpreter = lake.slice(2, lake.indexOf("\n"));
  const toolchain = await writeToolchain(
    path.join(fixture.root, "toolchain"),
    lake
  );
  const { child, client, diagnostics } = await fixture.start(
    cleanup,
    toolchain,
    {
      name: "lean-concurrent-checks-test",
      waitFor: "exit-and-close"
    },
    { staged: true }
  );
  const { pid } = child;
  assert.ok(pid !== undefined);
  const pending = new Set<string>();
  const begin = (file: keyof typeof sources) => {
    const controller = new AbortController();
    pending.add(file);
    const result = diagnostics(file, 30_000, controller.signal).finally(() => {
      pending.delete(file);
    });
    return { file, controller, result };
  };
  const requests = [begin("First.lean"), begin("Second.lean")] as const;
  const [first, second] = requests;
  const settled = Promise.allSettled([first.result, second.result]);
  try {
    const [a, b] = await waitFor(
      context,
      async () => {
        const { stages, processes } = await observeStage(fixture.staging, pid);
        const prepared = requests.map((request) => {
          const stage = stages.find((copy) =>
            existsSync(readyPath(copy, request.file))
          );
          const command = `${interpreter}\u0000/toolchain/bin/lake\u0000lean\u0000/project/${request.file}\u0000--\u0000--json\u0000`;
          const process = processes.find((owned) => owned.command === command);
          return stage !== undefined && process
            ? { ...request, stage, process }
            : null;
        });
        const [left, right] = prepared;
        if (!left || !right) {
          return null;
        }
        assert.equal(stages.length, 2);
        return [left, right] as const;
      },
      "both diagnostics in their stages",
      performance.now() + 12_000
    );
    assert.notEqual(a.process.id, b.process.id);
    assert.notEqual(a.stage, b.stage);
    assert.equal(pending.size, 2);
    const { tools } = await client.listTools({}, { timeout: 5000 });
    assert.deepEqual(tools.map(({ name }) => name).toSorted(), [
      "lean_diagnostics",
      "lean_open_verification",
      "lean_verify"
    ]);
    assert.equal(pending.size, 2);
    const release = async (request: typeof a) => {
      await writeFile(path.join(request.stage, "project", "release"), "");
      const result = await request.result;
      assert.equal(result.isError, false);
      assert.deepEqual(result.structuredContent, {
        project: fixture.project,
        status: "passed",
        diagnostics: [],
        diagnosticsTruncated: false,
        output: sources[request.file].trimEnd()
      });
      assert.ok(!existsSync(request.stage));
    };
    if (cancel) {
      const reason = new SdkError(
        SdkErrorCode.RequestTimeout,
        "cancel only the first diagnostics request"
      );
      a.controller.abort(reason);
      const [outcome] = await Promise.allSettled([a.result]);
      assert.ok(outcome.status === "rejected");
      assert.equal(outcome.reason, reason);
      await waitFor(
        context,
        async () =>
          !existsSync(a.stage) &&
          (await processEnded(a.process)) &&
          (await processCommand(a.process.id)) !== a.process.command
            ? true
            : null,
        "cancelled request cleanup"
      );
      assert.ok(pending.has(b.file));
      assert.equal(await processEnded(b.process), false);
      assert.equal(await processCommand(b.process.id), b.process.command);
      assert.ok(existsSync(readyPath(b.stage, b.file)));
    }
    await release(b);
    if (!cancel) {
      assert.ok(pending.has(a.file));
      await release(a);
    }
    await fixture.assertStagesEmpty();
    const files = await readdir(fixture.project);
    assert.deepEqual(files.toSorted(), [
      ...Object.keys(sources),
      "lakefile.toml"
    ]);
    await fixture.assertSources();
  } finally {
    first.controller.abort();
    second.controller.abort();
    await settled;
  }
};

await test(
  "the installed verifier completes overlapping Lean diagnostics in reverse order",
  { skip: sandboxSkip(), timeout: 90_000 },
  async (context) => {
    await runOverlappingDiagnostics(context, false);
  }
);
await test(
  "cancelling one installed MCP diagnostics request leaves the other running",
  { skip: sandboxSkip(), timeout: 120_000 },
  async (context) => {
    await runOverlappingDiagnostics(context, true);
  }
);

const failure = { code: -32_603, message: "Fixture rejected initialization." };
const checkInitializationFailure = async (hold: boolean) => {
  const name = hold
    ? "failed initialization kills a stuck child"
    : "failed initialization closes the child";
  await test(name, async () => {
    const child = spawn(
      process.execPath,
      [
        "--eval",
        `
const { createInterface } = require("node:readline");
const input = createInterface({ input: process.stdin });
input.once("line", (line) => {
  ${hold ? "setInterval(() => {}, 1000);" : ""}
  const { id } = JSON.parse(line);
  const response = { jsonrpc: "2.0", id, error: ${JSON.stringify(failure)} };
  process.stdout.write(JSON.stringify(response) + "\\n");
});
`
      ],
      { stdio: ["pipe", "pipe", "inherit"] }
    );
    await assert.rejects(
      async () => {
        await using cleanup = new AsyncDisposableStack();
        await connectSpawnedClient(cleanup, child, {
          name: "lean-concurrent-checks-test",
          waitFor: "close",
          shutdownGrace: hold ? 250 : 5000,
          killWait: 1000
        });
      },
      hold
        ? (error: unknown) => {
            assert.ok(error instanceof SuppressedError);
            assert.ok(error.error instanceof Error);
            assert.match(
              error.error.message,
              /^The stdio child exceeded its shutdown grace period\.$/u
            );
            assert.ok(error.suppressed instanceof Error);
            assert.equal(error.suppressed.message, failure.message);
            return true;
          }
        : failure
    );
    assert.equal(child.exitCode, hold ? null : 0);
    assert.equal(child.signalCode, hold ? "SIGKILL" : null);
    for (const stream of [child.stdin, child.stdout]) {
      assert.ok(stream.destroyed);
      assert.deepEqual(stream.eventNames(), []);
    }
    assert.equal(child.listenerCount("close"), 0);
    assert.equal(child.listenerCount("error"), 0);
  });
};
await Promise.all([false, true].map(checkInitializationFailure));
