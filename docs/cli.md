# Run Lean and Lake

Use Node.js 24 or later. Install the CLI in a tools directory outside
the Lake project. The CLI installs its pinned runtime.
You can install it alongside the standalone MCP server.

```sh
pnpm add -D @lean-plugin/cli
pnpm exec lean-cli --help
pnpm exec lean-cli --version
pnpm exec lean-cli lake --version
```

## Run native commands

Run these commands only on trusted code. Lean and Lake run with your
permissions and can modify the project. They use the bundled toolchain
and share its local cache. The CLI passes arguments after `lake` to Lake.

```sh
project=/absolute/path/to/project
pnpm exec lean-cli "$project/Example.lean"
pnpm exec lean-cli lake --dir "$project" check
pnpm exec lean-cli lake --dir "$project" env lean --print-prefix
```

## Check a project in isolation

Use the absolute path of an approved Lake project.
Prepare a regular `lake-manifest.json` and any project dependencies first.
Pass a project-relative file to `diagnostics`.

```sh
pnpm exec lean-cli verify --project "$project"
pnpm exec lean-cli diagnostics Main.lean --project "$project"
```

Without `--project`, the CLI uses the working directory or the absolute
path pinned by `LEAN_PLUGIN_PROJECT`. A pin takes precedence over caller
selection.

These commands use the same verifier as Lean MCP. They run in a disposable
copy of the project and require Bubblewrap on Linux or `sandbox-exec`
on macOS. Each check writes one JSON result to standard output.

| Exit | Meaning |
| --- | --- |
| 0 | The check passed. |
| 1 | Lean rejected the file or proof. |
| 2 | The invocation or project input is invalid. |
| 3 | The runtime or isolated check is unavailable. |
