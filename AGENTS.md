# Lean skill interfaces

Match the tool names and invocation forms required by the applicable
[`leanprover/skills`](https://github.com/leanprover/skills) guide.
Check the guide and [supported scope](docs/lean-skills-contract.md) before
changing a CLI, MCP tool, bundled skill, or its callers.
Keep isolated checks isolated when migrating a caller.

## Checks and guidance

Test observable behavior through actual consumers, commands, or rendered interfaces.
Remove tests that only compare source strings or declared input values.
Document workflows and non-obvious contracts, not discoverable settings.
Keep code self-explanatory and omit redundant comments.
Preserve required notices, safety constraints, and real output contracts.
