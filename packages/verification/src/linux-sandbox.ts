import { bubblewrap } from "../../runtime/src/runtime-sandbox.ts";
import type { Phase } from "./lean-process.ts";
import { runPhase } from "./lean-process.ts";

export const runSandboxPhase = async (
  phase: Phase,
  args: readonly string[],
  signal: AbortSignal,
  outputSuffix?: string,
  source?: string
) =>
  await runPhase(
    {
      phase,
      executable: bubblewrap,
      source,
      sandboxStatus: "bubblewrap",
      args: ["--json-status-fd", "3", ...args],
      outputSuffix
    },
    { signal, clock: globalThis }
  );
