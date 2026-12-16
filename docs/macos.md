# Run Lean diagnostics and verification on macOS

Install `@lean-mcp/lean-mcp` outside the approved Lake project.
npm or pnpm selects the macOS runtime that matches the Node.js architecture.
Leave `LEAN_SYSROOT` unset to use it. An [explicit override](../README.md#choose-the-runtime)
takes precedence.

Launch `node_modules/.bin/lean-mcp` with the Lake project as its working
directory. If your host cannot set the working directory, set
`LEAN_PLUGIN_PROJECT` to its absolute path.
Set `NODE_USE_SYSTEM_CA=1` in the server environment with Node.js 24.6 or later.

Both tools require `/usr/bin/sandbox-exec`. Apple has deprecated this command.
Use Linux with Bubblewrap if the command is unavailable.
Only check approved code. macOS process groups offer less isolation than
Linux PID namespaces.

File diagnostics run `lake lean` without network access. For package checks,
prepare a regular `lake-manifest.json` and the project's dependencies first.
If `.lake` exists, it must be an ordinary directory.

The server builds and exports the default targets in a network-denied
Seatbelt sandbox. Only the copy's `.lake` directory is writable by the build.
Lake then checks the fresh export for unapproved axioms and replays it in
the default kernel under its native sandbox. A failed export stops the check.
