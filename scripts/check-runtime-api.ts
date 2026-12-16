import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { openRuntime } from "@lean-plugin/runtime";

await assert.rejects(openRuntime({ signal: AbortSignal.abort() }), {
  name: "AbortError"
});
const [first, second] = await Promise.all([
  openRuntime({ cache: true }),
  openRuntime({ cache: true })
]);
await using runtime = first;
await using concurrent = second;
const { sysroot } = runtime;
assert.equal(concurrent.sysroot, sysroot);
assert.ok(path.isAbsolute(sysroot));
assert.equal(runtime.lean, path.join(sysroot, "bin/lean"));
assert.equal(runtime.lake, path.join(sysroot, "bin/lake"));
assert.equal(runtime.env.LEAN_SYSROOT, sysroot);
assert.equal(
  execFileSync(runtime.lean, ["--print-prefix"], {
    env: runtime.env,
    encoding: "utf-8"
  }).trim(),
  sysroot
);
console.log(sysroot);
