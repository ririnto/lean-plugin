import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import type { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";

import { installPackage } from "./support/install.ts";
import { connectSpawnedClient } from "./support/mcp.ts";
import { readProcessFile, waitFor } from "./support/process.ts";
import { probeSandbox } from "./support/sandbox.ts";
import { prepareStaging } from "./support/staging.ts";

const testTimeout = 60_000;
const heldFiles = ["First.lean", "Second.lean"];
const cases = [
  { name: "stdin EOF drains active checks", action: "eof", code: 0 },
  { name: "SIGTERM drains active checks", action: "SIGTERM", code: 143 },
  { name: "SIGINT drains active checks", action: "SIGINT", code: 130 },
  { name: "SIGHUP drains active checks", action: "SIGHUP", code: 129 },
  {
    name: "readiness timeout still drains the started check",
    action: "readiness-timeout",
    code: 0
  },
  {
    name: "a check completes before ordinary shutdown",
    action: "control",
    code: 0
  }
] as const;

const bubblewrapSkip = (): string | false => {
  let reason: string | false = "Lean shutdown checks require Linux.";
  if (process.platform === "linux") {
    const probe = probeSandbox();
    reason =
      probe.status === 0
        ? false
        : `Bubblewrap cannot start: ${probe.error?.message ?? (probe.stderr.trim() || `status ${probe.status}, signal ${probe.signal}`)}`;
  }
  return reason;
};

const prepare = async (cleanup: AsyncDisposableStack) => {
  const { root, project, staging, preload } = await prepareStaging(
    "/tmp/lean-shutdown-",
    cleanup
  );
  const toolchain = path.join(root, "toolchain");
  const bin = path.join(toolchain, "bin");
  await mkdir(bin, { recursive: true });
  await Promise.all([
    ...[...heldFiles, "Control.lean"].map(async (file) => {
      await writeFile(path.join(project, file), "example : True := trivial\n");
    }),
    writeFile(
      path.join(bin, "lean"),
      "#!/bin/sh\nprintf 'Lean (version 4.36.0, stub)\\n'\n",
      {
        mode: 0o700
      }
    ),
    writeFile(
      path.join(bin, "lake"),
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
`,
      { mode: 0o700 }
    )
  ]);
  return {
    command: await installPackage(root, 15_000),
    project,
    toolchain,
    staging,
    preload
  };
};

const readProcessState = async (id: number) => {
  const stat = await readProcessFile(`/proc/${id}/stat`);
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return {
    parent: Number(fields[1]),
    started: fields[19] ?? null,
    exited: fields[0] === "Z"
  };
};

interface OwnedProcess {
  id: number;
  started: string;
  command: string;
}

const observeOwnedDescendants = async (
  pid: number,
  record: (process: OwnedProcess) => void
): Promise<void> => {
  for (const result of await Promise.allSettled(
    String.prototype.trim
      .call(await readProcessFile(`/proc/${pid}/task/${pid}/children`))
      .split(/\s+/u)
      .filter(Boolean)
      .map(async (entry) => {
        const id = Number(entry);
        const { parent, started, exited } = await readProcessState(id);
        if (parent === pid && started !== null && !exited) {
          const command = await readProcessFile(`/proc/${id}/cmdline`);
          const { started: currentStart } = await readProcessState(id);
          if (currentStart === started) {
            record({ id, started, command });
            await observeOwnedDescendants(id, record);
          }
        }
      })
  )) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
};

const diagnostics = async (client: Client, file: string) =>
  await client.callTool(
    { name: "lean_diagnostics", arguments: { file } },
    { timeout: 12_000 }
  );

const readOutcome = async (client: Client, file: string) => {
  let outcome: unknown = null;
  try {
    outcome = await diagnostics(client, file);
  } catch (error) {
    outcome = error;
  }
  return outcome;
};

const exercise = async (
  fixture: Awaited<ReturnType<typeof prepare>>,
  { action, code }: (typeof cases)[number],
  deadline: number
) => {
  const child = spawn(
    process.execPath,
    ["--import", fixture.preload, fixture.command],
    {
      env: {
        ...getDefaultEnvironment(),
        LEAN_PLUGIN_PROJECT: fixture.project,
        LEAN_PLUGIN_TOOLCHAIN: fixture.toolchain
      }
    }
  );
  const descendants = new Map<string, OwnedProcess>();
  const observe = async () => {
    const { pid, exitCode, signalCode } = child;
    let held = 0;
    if (pid !== undefined && exitCode === null && signalCode === null) {
      const { parent } = await readProcessState(pid);
      if (parent === process.pid) {
        await observeOwnedDescendants(pid, (owned) => {
          descendants.set(`${owned.id}:${owned.started}`, owned);
          held += Number(owned.command === "sleep\u000060\u0000");
        });
      }
    }
    return held;
  };
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    if (child.pid !== undefined) {
      await waitFor(
        async () => {
          const exited = await Promise.all(
            Array.from(descendants.values(), async ({ id, started }) => {
              const current = await readProcessState(id);
              return current.started !== started || current.exited;
            })
          );
          return exited.every(Boolean) ? true : null;
        },
        "the owned toolchain processes to end",
        Math.min(deadline, performance.now() + 5000)
      );
      if (action === "readiness-timeout") {
        assert.ok(
          [...descendants.values()].some(
            ({ command }) => command === "sleep\u000060\u0000"
          ),
          "The readiness-timeout case must observe the started toolchain child."
        );
        assert.equal(child.exitCode, code);
        assert.deepEqual(await readdir(fixture.staging), []);
      }
    }
  });
  const stderr: Buffer[] = [];
  const { client, waitForExit } = await connectSpawnedClient(cleanup, child, {
    name: "lean-shutdown-test",
    deadline,
    killWait: testTimeout,
    onStderr: (chunk) => {
      stderr.push(chunk);
    }
  });
  cleanup.defer(async () => {
    await observe();
  });
  if (action === "control") {
    const result = await diagnostics(client, "Control.lean");
    assert.deepEqual(result.structuredContent, {
      status: "passed",
      output: "control completed"
    });
    assert.notEqual(result.isError, true);
    assert.equal(child.exitCode, null);
    assert.deepEqual(await readdir(fixture.staging), []);
    child.stdin.end();
  } else {
    const pending = (
      action === "readiness-timeout" ? heldFiles.slice(0, 1) : heldFiles
    ).map(async (file) => await readOutcome(client, file));
    const until = Math.min(deadline, performance.now() + 5000);
    await waitFor(
      async () => {
        const held = await observe();
        const stages = await readdir(fixture.staging);
        return held === heldFiles.length &&
          stages.length === heldFiles.length &&
          stages.every((entry) =>
            existsSync(path.join(fixture.staging, entry, "project", "active"))
          )
          ? true
          : null;
      },
      "both staged checks to start",
      until
    );
    if (action === "eof" || action === "readiness-timeout") {
      child.stdin.end();
    } else {
      assert.ok(child.kill(action));
    }
    assert.ok(
      await waitForExit(Math.min(deadline, performance.now() + 5000)),
      "The installed server did not exit after shutdown."
    );
    assert.deepEqual(await readdir(fixture.staging), []);
    for (const outcome of await Promise.all(pending)) {
      assert.ok(
        outcome instanceof Error,
        "An active check must end without a result."
      );
      assert.match(outcome.message, /Connection closed/u);
    }
  }
  assert.ok(
    await waitForExit(Math.min(deadline, performance.now() + 5000)),
    "The installed server did not exit."
  );
  assert.equal(child.exitCode, code, Buffer.concat(stderr).toString("utf-8"));
  assert.deepEqual(await readdir(fixture.staging), []);
};

await test(
  "the installed verifier drains checks before server shutdown",
  { timeout: testTimeout },
  async (context) => {
    const deadline = performance.now() + testTimeout;
    const skip = bubblewrapSkip();
    await using cleanup = new AsyncDisposableStack();
    const fixture = skip === false ? await prepare(cleanup) : null;
    await Promise.all(
      cases.map(async (scenario) => {
        await context.test(scenario.name, { skip }, async () => {
          assert.ok(fixture !== null);
          await (scenario.action === "readiness-timeout"
            ? assert.rejects(
                exercise(fixture, scenario, deadline),
                /^Error: Timed out waiting for both staged checks to start\.$/u
              )
            : exercise(fixture, scenario, deadline));
        });
      })
    );
  }
);
