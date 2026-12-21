import type { LeanRuntime } from "@lean-plugin/runtime";

import { loadRuntime } from "./lean-runtime.ts";

export const installedRuntime = (signal: AbortSignal) => {
  let preparation: Promise<LeanRuntime> | undefined;
  return {
    async open(project: string) {
      preparation ??= loadRuntime().then(
        async ({ openRuntime }) => await openRuntime({ project, signal })
      );
      const pending = preparation;
      let runtime;
      try {
        runtime = await pending;
      } catch (error) {
        if (preparation === pending) {
          preparation = undefined;
        }
        throw error;
      }
      runtime.assertOutside(project);
      return runtime.sysroot;
    },
    async [Symbol.asyncDispose]() {
      if (preparation !== undefined) {
        const runtime = await preparation;
        await runtime.close();
      }
    }
  };
};
