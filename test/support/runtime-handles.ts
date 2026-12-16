import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { openRuntime } from "@lean-plugin/runtime";

await using first = await openRuntime({ cache: true });
const metadata = path.join(first.sysroot, ".DS_Store");
await writeFile(metadata, "local metadata", { flag: "wx" });
await using second = await openRuntime({ cache: true });
assert.notEqual(second.sysroot, first.sysroot);
await Promise.all(
  [first, second].map(async (runtime) => {
    assert.equal(
      await readFile(path.join(runtime.sysroot, "lib/lean/Std.olean"), "utf-8"),
      "fixture"
    );
  })
);
assert.equal(await readFile(metadata, "utf-8"), "local metadata");
