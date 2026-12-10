import assert from "node:assert/strict";
import { test } from "node:test";

import { applyFixes } from "markdownlint";
import { lint } from "markdownlint/sync";

import noEmDash from "./no-em-dash.ts";

await test("checks em-dash locations", () => {
  for (const [markdown, locations] of [
    ["Read the guide \u2014 then run the check.\n", [[1, 16]]],
    ["Read the guide, then run the check.\n", []],
    ["- List text \u2014 checked.\n", [[1, 13]]],
    ["# A heading \u2014 an example\n", []],
    ['> A quoted \u2014 phrase.\n\n"An exact \u2014 quotation."\n', []],
    ["> > [!NOTE]\n> > Nested \u2014 quote.\n>\n> Outer \u2014 quote.\n", []],
    ["- > [!NOTE]\n  > Listed \u2014 quote.\n", []],
    [
      "> [!NOTE]\n> Alert \u2014 text.\n>\n> > [!NOTE]\n> > Nested \u2014 quote.\n",
      [[2, 9]]
    ],
    ["Use `input \u2014 output` here.\n", []],
    ["Use <code>input \u2014 output</code> here.\n", [[1, 17]]],
    ["```text\nInput \u2014 output\n```\n", []],
    ["Use [the guide](https://example.org/a\u2014b).\n", []],
    [
      "\u2014 outside quotes.\n\n> [!NOTE]\n> Alert \u2014 text.\n",
      [
        [1, 1],
        [4, 9]
      ]
    ]
  ] as const) {
    const { markdown: errors = [] } = lint({
      config: { default: false, "docs/no-em-dash": true },
      customRules: [noEmDash],
      strings: { markdown }
    });
    assert.deepEqual(
      errors.map(({ errorRange, lineNumber }) => [lineNumber, errorRange?.[0]]),
      locations,
      JSON.stringify(markdown)
    );
    assert.equal(applyFixes(markdown, errors), markdown);
  }
});

await test("exempts generated documents, licenses and front matter", () => {
  const errors = lint({
    config: { default: false, "docs/no-em-dash": true },
    customRules: [noEmDash],
    strings: {
      "docs/LICENSE.md": "License \u2014 text.\n",
      "docs/generated.md": "<!-- generated -->\n\nGenerated \u2014 prose.\n",
      "docs/ordinary.md":
        "---\ntitle: A \u2014 B\n---\n\nAuthored \u2014 prose.\n"
    }
  });
  assert.deepEqual(errors["docs/LICENSE.md"], []);
  assert.deepEqual(errors["docs/generated.md"], []);
  assert.deepEqual(
    errors["docs/ordinary.md"]?.map(({ errorRange, lineNumber }) => [
      lineNumber,
      errorRange
    ]),
    [[5, [10, 1]]]
  );
});
