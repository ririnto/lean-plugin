# Copy Markdownlint character rules

Copy the files for each rule you adopt into your repository's `rules/` directory.
Use Markdownlint CLI2 with a Node.js runtime that can load TypeScript.

| Rule | Files |
| --- | --- |
| `docs/no-box-drawing` | `no-box-drawing.ts`, `no-box-drawing.test.ts`, |
| | and `no-box-drawing.LICENSE` |
| `docs/no-em-dash` | `no-em-dash.ts`, `markdown-prose.ts`, |
| | `no-em-dash.test.ts`, and `no-em-dash.LICENSE` |

Merge these entries into `.markdownlint-cli2.jsonc` for both rules.
When migrating the former box search-replace setup, remove its box entry and
remove the plugin registration and dependency if no other search-replace rules
use them.

```json
{
  "config": {
    "docs/no-box-drawing": true,
    "docs/no-em-dash": true
  },
  "customRules": ["rules/no-box-drawing.ts", "rules/no-em-dash.ts"]
}
```

## Coverage

- `docs/no-box-drawing` checks the Markdown body for box-drawing characters.
  It checks U+2500 through U+257F, including in code blocks.
  The rule skips any lines Markdownlint recognizes as YAML front matter.
  Use `+--` and `|` for ASCII trees.
- `docs/no-em-dash` reports U+2014 in paragraphs, list items, and GitHub alerts.
  It skips headings, literal quotations, ordinary block quotes, Markdown code
  spans and blocks, links and images, frontmatter, license files, and documents
  marked as generated.
  It checks the contents of inline HTML `<code>` as prose.

## Verify the copy

From the repository root, run the Markdown check and the copied tests.

```sh
pnpm exec markdownlint-cli2
node --test rules/no-box-drawing.test.ts rules/no-em-dash.test.ts
```
