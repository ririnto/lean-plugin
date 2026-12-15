# Run Lean diagnostics and verification from a Mac

## Native file diagnostics and package verification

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
`/usr/bin/sandbox-exec` without network access. Apple deprecates `sandbox-exec`;
if it is unavailable, use Linux. Run native checks only on approved code. A
macOS process group is not a Linux PID namespace. Use the VM if you need an
additional isolation boundary.

For package verification, `lake check` uses Lake's own Seatbelt profiles, not
an outer adapter sandbox. Prepare `lake-manifest.json` in advance. If `.lake`
exists, it must be a real directory. Lake may contact sources during
dependency resolution.

## Optional Linux VM

A macOS MCP client can run the installed server inside a local Lima Linux VM.
The guest runs the same Bubblewrap probes, diagnostics, and kernel replay as a
Linux installation.
Reading the packaged skill resources does not require either toolchain.

## Prepare the guest

1. Install [Lima](https://lima-vm.io/) on the Mac.
   From this repository, run:

   ```sh
   limactl start --name=lean-mcp examples/lean-mcp.yaml
   ```

   This example uses Apple virtualization and Debian 12.
   It does not mount host folders or forward the SSH agent or application ports.

2. In the guest, install Node.js 24.6.0 or later, Git, Bubblewrap, and the unpacked
   official Linux `nightly-2026-12-09` matching the **guest** architecture.
   For Apple silicon, use `lean-4.38.0-nightly-2026-12-09-linux_aarch64.tar.zst`.
   Unpack the release to `/opt/lean/nightly-2026-12-09` for this example.

3. Install the npm package in the guest.

   ```sh
   sudo install -d -o "$(id -u)" -g "$(id -g)" /opt/lean-mcp
   npm install --prefix /opt/lean-mcp @lean-mcp/lean-mcp
   ```

4. Prepare an approved Lake workspace **inside the guest**.
   Include its Lake manifest and offline dependencies.
   To check a Mac project without sharing your home, copy only that project into
   a new guest directory.
   A copy is not a live mount: later Mac edits or deletions do not update it.
   Make a fresh copy before relying on a result for later edits.

## Connect the macOS MCP client

This stdio example checks `/srv/lean/example` in the guest.
Replace it with the guest path of your approved project.
Use the absolute path printed by `command -v limactl` if the client does not
inherit your shell's `PATH`.

```json
{
  "mcpServers": {
    "lean": {
      "command": "limactl",
      "args": [
        "shell", "--workdir", "/", "--preserve-env=false", "lean-mcp", "--",
        "env", "NODE_USE_SYSTEM_CA=1", "LEAN_PLUGIN_PROJECT=/srv/lean/example",
        "LEAN_SYSROOT=/opt/lean/nightly-2026-12-09",
        "/opt/lean-mcp/node_modules/.bin/lean-mcp"
      ]
    }
  }
}
```

Start the VM with `limactl start lean-mcp` before connecting.
Run `lean_diagnostics` with a project-relative file, then `lean_verify` with
`{}` to check the package targets.
Use the [server timeout guidance](../README.md#configure-the-server).
After closing the client, use `limactl stop lean-mcp` to release VM memory.
