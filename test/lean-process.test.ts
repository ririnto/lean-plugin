import assert from "node:assert/strict";
import { test } from "node:test";

import { runPhase } from "../src/lean-process.ts";
import { waitFor } from "./support/process.ts";

await test("a phase distinguishes an exit status from sandbox startup failure", async () => {
  const { signal } = new AbortController();
  const startupNotice =
    "Bubblewrap could not start the Linux sandbox.\nfixture failure";
  await Promise.all(
    [null, startupNotice].map(async (notice) => {
      const reportsExit = notice === null;
      const result = await runPhase(
        {
          phase: "lean version",
          executable: "/bin/sh",
          sandboxStatus: "bubblewrap",
          args: [
            "-c",
            `${reportsExit ? "printf '{\"exit-code\":7}\\n' >&3;" : ""} printf 'fixture failure\\n' >&2; exit 7`
          ]
        },
        { signal, clock: globalThis }
      );
      assert.equal(result.code, 7);
      assert.equal(result.output, "fixture failure");
      assert.equal(result.sandboxStartupFailed, !reportsExit);
      assert.equal(result.sandboxStartupNotice, notice);
    })
  );
});

await test(
  "a completed native phase cleans up background work in its process group",
  { skip: process.platform !== "darwin", timeout: 15_000 },
  async (context) => {
    const result = await runPhase(
      {
        phase: "lake diagnostics",
        executable: "/bin/sh",
        args: ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"]
      },
      { signal: context.signal, clock: globalThis }
    );
    assert.equal(result.code, 0);
    assert.match(result.output, /^\d+$/u);
    await waitFor(() => {
      try {
        process.kill(Number(result.output), 0);
        return null;
      } catch (error) {
        assert.ok(
          error instanceof Error && "code" in error && error.code === "ESRCH"
        );
        return true;
      }
    }, "background phase process to exit");
  }
);

await test("a phase expires through its clock and returns the configured timeout", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const cases = [
    ["lean version", 5000],
    ["lake diagnostics", 120_000]
  ] as const;
  const results = Promise.all(
    cases.map(async ([phase, milliseconds]) => {
      const result = await runPhase(
        {
          phase,
          executable: process.execPath,
          args: ["--eval", "setTimeout(() => {}, 1_000)"]
        },
        { signal: new AbortController().signal, clock: globalThis }
      );
      assert.equal(result.code, null);
      assert.equal(
        result.timeoutNotice,
        `${phase} timed out after ${milliseconds / 1000} seconds.`
      );
      assert.equal(result.output, result.timeoutNotice);
    })
  );
  context.mock.timers.tick(120_000);
  await results;
});
