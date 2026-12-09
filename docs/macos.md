# Run verified checks from a Mac

A macOS MCP client can run the installed server inside a local Lima Linux VM.
The guest runs the same Bubblewrap probes, diagnostics, and kernel replay as a
Linux installation.
The macOS Lean toolchain alone cannot run sandboxed `lake check`.
You do not need a VM just to read the packaged skill resources on a Mac.

## Prepare the guest

1. Install [Lima](https://lima-vm.io/) on the Mac.
   From this repository, run:

   ```sh
   limactl start --name=lean-mcp examples/lean-mcp.yaml
   ```

   This example uses Apple virtualization and Debian 12.
   It does not mount host folders or forward the SSH agent or application ports.

2. In the guest, install Node.js 24 or later, Git, Bubblewrap, and the unpacked
   official Lean 4.36.0 Linux release matching the **guest** architecture.
   For Apple silicon, use `lean-4.36.0-linux_aarch64.tar.zst`.
   The example below uses `/opt/lean-4.36.0` for the unpacked release.

3. Pack the adapter on the Mac and copy the tarball into the guest:

   ```sh
   pnpm pack --out lean-plugin.tgz
   limactl copy lean-plugin.tgz lean-mcp:/tmp/lean-plugin.tgz
   ```

   In a guest shell, install it in an application directory:

   ```sh
   sudo install -d -o "$(id -u)" -g "$(id -g)" /opt/lean-mcp
   npm install --prefix /opt/lean-mcp /tmp/lean-plugin.tgz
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
        "env", "LEAN_PLUGIN_PROJECT=/srv/lean/example",
        "LEAN_PLUGIN_TOOLCHAIN=/opt/lean-4.36.0",
        "/opt/lean-mcp/node_modules/.bin/lean-plugin"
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
