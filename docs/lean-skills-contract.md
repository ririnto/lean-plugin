# Lean skill interfaces

The bundled guides come from [`leanprover/skills`](https://github.com/leanprover/skills).
Read the archived source revision with the command in [Update the bundled Lean skills](update-lean-skills.md).
Their commands run on trusted projects with the caller's permissions.
The installed `lean` and `lake` commands use this package's pinned toolchain.
They do not install alternate toolchains, external repositories, executables,
or dependencies required by a guide.

- `lean-bisect` runs `script/lean-bisect FILE` from a Lean source checkout
  on a standalone file.
- `lean-mwe` runs `lake exe cache get`, `lake env lean FILE`, and
  `lake exe minimize FILE [--resume]` in an external minimizer project.
- `lean-pr` describes Lean contribution conventions without prescribing a
  CLI or MCP tool.
- `lean-proof` describes proof development without prescribing a CLI or MCP
  tool.
- `lean-setup` runs `cmake`, `make`, `elan toolchain link`, `lean --version`,
  and `./test_single.sh` in a Lean source checkout. It requires build tools
  and an independently installed elan.
- `mathlib-build` runs `lake exe cache get`, `lake build`, and
  `lake exe runLinter` in a prepared Mathlib project.
- `mathlib-pr` runs `lake exe mk_all` in a Mathlib checkout.
- `mathlib-review` describes Mathlib review conventions without prescribing a
  CLI or MCP tool.
- `nightly-testing` describes Mathlib nightly-testing branches without
  prescribing a CLI or MCP tool.

The guides do not prescribe `lean-verify`, `lean-diagnostics`, or an MCP
tool name. The isolated commands have a separate security and output
contract described in [Run Lean and Lake](cli.md). Use native commands
only when the caller accepts their permissions, writes, and output format.

The installed-client checks run the native `lean`, `lake`, and `leanchecker`
entry points and exercise both success and failure. The installed MCP check
reads every bundled guide as a resource and checks its bytes against the
archive. External guide workflows require their own projects and tools.
