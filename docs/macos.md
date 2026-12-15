# Run Lean diagnostics and verification from a Mac

Run the installed `lean-mcp` executable directly on the Mac.
Set the server working directory to a dedicated, approved Lake project.
In the [MCP server environment](../README.md#configure-the-server), set
`NODE_USE_SYSTEM_CA` to `"1"` for Node.js 24.6.0 or later.
[Install Lean once](../README.md#install-lean-once) and leave `LEAN_SYSROOT` unset.
Use `~/.local/share/lean-plugin/` for direct sessions. When the host supplies
both `PLUGIN_ROOT` and `PLUGIN_DATA`, unpack directly in the data directory.
For Apple silicon Node.js, extract
`lean-4.38.0-nightly-2026-12-09-darwin_aarch64.tar.zst` to get
`$PLUGIN_DATA/lean-4.38.0-nightly-2026-12-09-darwin_aarch64` in a plugin.
If the host cannot set the working directory, use an absolute
`LEAN_PLUGIN_PROJECT` override.
If you already set `LEAN_SYSROOT` to the absolute path of this release
elsewhere, keep that override.

The [diagnostics tool](../README.md#tools) uses native `lake lean` under
`/usr/bin/sandbox-exec` without network access.
Apple has deprecated `sandbox-exec`.
If it is unavailable, use Linux.
Run native checks only on approved code.
A macOS process group does not provide Linux PID namespace isolation.

For package verification, `lake check` uses Lake's own Seatbelt profiles
without an outer adapter sandbox.
Prepare `lake-manifest.json` in advance.
If `.lake` exists, it must be a real directory.
Lake may contact sources during dependency resolution.
