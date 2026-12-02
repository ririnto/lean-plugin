import path from "node:path";
import { pipeline } from "node:stream/promises";
import { run } from "node:test";
import { spec as SpecReporter } from "node:test/reporters";

import { globalSetup, globalTeardown } from "../test/support/install.ts";

const requiredCases = new Map([
  [
    "test/consumer.test.ts",
    new Set([
      "elaborates a valid Lean file",
      "accepts a valid proof",
      "rejects a proof with sorry",
      "reports a missing Lake manifest after the Lean probe"
    ])
  ],
  [
    "test/structured-output.test.ts",
    new Set([
      "returns a structured passed result",
      "returns a structured failed result"
    ])
  ],
  [
    "test/protocol-input.test.ts",
    new Set(["reports the Lean version probe exit code"])
  ],
  [
    "test/output-streams.test.ts",
    new Set(["real Lean output beginning with bwrap remains a failed check"])
  ]
]);

await globalSetup();
try {
  const tests = run({ concurrency: true, globPatterns: ["**/*.test.ts"] });
  tests.on("test:pass", ({ file, name, skip, todo }) => {
    if (
      typeof file === "string" &&
      (skip ?? false) === false &&
      (todo ?? false) === false
    ) {
      requiredCases.get(path.relative(process.cwd(), file))?.delete(name);
    }
  });
  tests.on("test:summary", ({ success }) => {
    if (!success) {
      process.exitCode = 1;
    }
  });

  await pipeline(tests, new SpecReporter(), process.stdout, { end: false });
} finally {
  await globalTeardown();
}

for (const [file, names] of requiredCases) {
  for (const name of names) {
    console.error(`Required Linux proof case did not pass: ${file}: ${name}`);
    process.exitCode = 1;
  }
}
