# Check a Lean project

Use Node.js 24 or later. Install the CLI outside the approved Lake project.
It includes the matching runtime through npm. Prepare a regular
`lake-manifest.json` and any project dependencies before checking.

```sh
pnpm add -D @lean-plugin/cli
pnpm exec lean-plugin verify --project "$PWD/assets/Proof"
pnpm exec lean-plugin diagnostics Main.lean --project "$PWD/assets/Proof"
```

Without `--project`, the command uses the working directory or the absolute
path pinned by `LEAN_PLUGIN_PROJECT`. A pin takes precedence over caller
selection. Use a project-relative file for diagnostics.

The CLI runs the same isolated checks as Lean MCP. It uses a disposable
copy of the project and requires Bubblewrap on Linux or `sandbox-exec`
on macOS. Each check writes one JSON result to standard output.

| Exit | Meaning |
| --- | --- |
| 0 | The check passed. |
| 1 | Lean rejected the file or proof. |
| 2 | The invocation or project input is invalid. |
| 3 | The runtime or isolated check is unavailable. |
