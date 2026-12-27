# Run Lean and Lake

Use Node.js 24 or later. Install the CLI in a tools directory outside
the Lake project. The CLI installs its pinned runtime.
Install `@lean-plugin/mcp` separately to use `lean-mcp`.

```sh
pnpm add -D @lean-plugin/cli
pnpm exec lean --version
pnpm exec lake --version
```

The CLI also exposes `leanchecker` to replay an exported proof. Lake can
run its bundled auxiliary tools through `lake env`.

## Run native commands

Run these commands only on trusted code. Lean and Lake run with your
permissions and can modify the project. They use the bundled toolchain
and share its local cache. The `lake` command passes its arguments to Lake.

```sh
project=/absolute/path/to/project
pnpm exec lean "$project/Example.lean"
pnpm exec lake --dir "$project" env lean --print-prefix
pnpm exec lake --dir "$project" env lean "$project/Example.lean"
pnpm exec lake --dir "$project" build
```

Run `lake check` from the project directory.
Lake does not accept `--dir` or `--file` for sandboxed commands.

```sh
tools=$PWD
(cd "$project" && "$tools/node_modules/.bin/lake" check)
```

`lake check` uses Lake's own proof sandbox and runs against the project
directory. It does not make the disposable project copy used by `lean-verify`.
Use it only for trusted projects because Lake starts with your permissions.
For a file with workspace dependencies, `lake lean FILE -- --json` builds
imports and emits Lean's JSON messages. Native output and exit codes are not
the isolated commands' JSON result and status contract.

`leanchecker --from-export FILE` replays a Lean export. It does not accept
an `.olean` file directly or establish that the export represents the current
project. For the bundled upstream guides and their prerequisites, see
[Lean skill interfaces][skill-interfaces].

## Check a project in isolation

Use the absolute path of an approved Lake project.
Prepare a regular `lake-manifest.json` and any project dependencies first.
Pass a project-relative file to `lean-diagnostics`.

```sh
pnpm exec lean-verify --project "$project"
pnpm exec lean-diagnostics Main.lean --project "$project"
```

Without `--project`, the CLI uses the working directory or the absolute
path pinned by `LEAN_PLUGIN_PROJECT`. A pin takes precedence over caller
selection.

These commands use the same verifier as Lean MCP. They run in a disposable
copy of the project and require Bubblewrap on Linux or `sandbox-exec`
on macOS. Each check writes one JSON result to standard output.

`lean-diagnostics` includes the start position for each structured diagnostic.
When Lean reports an end position, the diagnostic includes `endPos` with
`line` and `column`. Lines start at 1 and columns count Unicode code points
from 0.

Both commands exclude the default `.lake/build` directory from the
project copy so Lake rebuilds local modules that use `include_str`.
The copy keeps prepared dependencies. Declare generated inputs with Lake's
`input_file` and `needs` for incremental builds, dependencies and custom
layouts such as linked build trees.
See the [path example](https://github.com/ririnto/lean-plugin/blob/main/examples/Paths.lean)
for a bounded check of observations from TypeScript.

| Exit | Meaning |
| --- | --- |
| 0 | The check passed. |
| 1 | Lean rejected the file or proof. |
| 2 | The invocation or project input is invalid. |
| 3 | The runtime or isolated check is unavailable. |

[skill-interfaces]: https://github.com/ririnto/lean-plugin/blob/main/docs/lean-skills-contract.md
