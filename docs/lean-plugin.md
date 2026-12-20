# Run Lean and the Lean MCP server

Use Node.js 24 or later on macOS or glibc Linux, on x64 or arm64.
Install outside the Lake project.
The integrated package installs the scoped CLI and MCP server.
Both the integrated and scoped CLI packages expose `lean`, `lake`, and
`leanchecker`.
They also expose the isolated commands `lean-verify` and `lean-diagnostics`.
The integrated package also exposes `lean-mcp`.
Keep any older CLI that exposes a local `lean-plugin` bin in a separate
tools directory so it cannot intercept `npx lean-plugin`.
Run native Lean and Lake commands only on trusted projects. They run with
your permissions and can modify project files.

```sh
npm install lean-plugin
npx lean-plugin --version
npx lean --version
npx lake --version
project=/absolute/path/to/project
npx lake --dir "$project" env lean "$project/Main.lean"
npx lake --dir "$project" build
```

Use the isolated commands for checks that need the plugin's security and
JSON result contract.

```sh
npx lean-diagnostics Main.lean --project "$project"
npx lean-verify --project "$project"
```

Set `project` to the absolute path of an approved Lake project.
Only diagnostics and proof checks use an isolated copy of the project.
Run `lake check` from the project directory to use Lake's own proof sandbox
against that directory. Use `lean-verify` for the additional isolated copy.

## Connect an MCP client

Use the installed `node_modules/.bin/lean-mcp` executable.
The server reads MCP requests from stdin and writes responses to stdout.
Set the working directory to an approved Lake project or pin its absolute
path with `LEAN_PLUGIN_PROJECT`.
Keep the host's authorization checks for project execution.

For CI without the MCP server, install `@lean-plugin/cli`.
For a standalone `lean-mcp` server, install `@lean-plugin/mcp`.
