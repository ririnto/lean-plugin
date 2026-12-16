# Run Lean and the Lean MCP server

Use Node.js 24 or later on macOS or glibc Linux, on x64 or arm64.
Install outside the Lake project.
The integrated package installs the scoped CLI and MCP server.
Both the integrated and scoped CLI packages expose `lean`.
When both are installed together, either entry point supports `lean mcp`.
Keep any older CLI that exposes a local `lean-plugin` bin in a separate
tools directory so it cannot intercept `npx lean-plugin`.

```sh
npm install lean-plugin
npx lean-plugin --version
npx lean-plugin lake --version
project=/absolute/path/to/project
npx lean-plugin diagnostics Main.lean --project "$project"
npx lean-plugin verify --project "$project"
```

Set `project` to the absolute path of an approved Lake project.
Lean and Lake run with your permissions.
Only diagnostics and proof checks use an isolated copy of the project.

## Connect an MCP client

Use the installed `node_modules/.bin/lean` executable with the single
argument `mcp`, or run `npx lean-plugin mcp`.
The server reads MCP requests from stdin and writes responses to stdout.
Set the working directory to an approved Lake project or pin its absolute
path with `LEAN_PLUGIN_PROJECT`.
Keep the host's authorization checks for project execution.

For CI without the MCP server, install `@lean-plugin/cli`.
For a standalone `lean-mcp` server, install `@lean-plugin/mcp`.
