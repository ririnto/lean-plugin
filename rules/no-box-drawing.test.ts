import assert from "node:assert/strict";
import { test } from "node:test";

import { applyFixes } from "markdownlint";
import { lint } from "markdownlint/sync";

import noBoxDrawing from "./no-box-drawing.ts";

await test("reports the first box character and accepts an ASCII tree", () => {
  const markdown =
    "---\ntitle: \u2500\n---\n\n```text\n+-- root\n|   child\n\u{1F600} \u2500\u257F\n```\n";
  const { markdown: errors = [] } = lint({
    config: { default: false, "docs/no-box-drawing": true },
    customRules: [noBoxDrawing],
    strings: { markdown }
  });
  assert.deepEqual(
    errors.map(({ errorRange, fixInfo, lineNumber, ruleNames }) => ({
      errorRange,
      fixInfo,
      lineNumber,
      ruleNames
    })),
    [
      {
        errorRange: [4, 1],
        fixInfo: null,
        lineNumber: 8,
        ruleNames: ["docs/no-box-drawing"]
      }
    ]
  );
  assert.equal(applyFixes(markdown, errors), markdown);
});
