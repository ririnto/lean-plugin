# Run Lean diagnostics and verification from a Mac

## Native file diagnostics

Run the installed `lean-plugin` executable directly on the Mac.
Set `LEAN_PLUGIN_PROJECT` to a dedicated, approved Lake project on the Mac and
`LEAN_PLUGIN_TOOLCHAIN` to the unpacked official macOS `nightly-2026-12-09`.
For Apple silicon, use `lean-4.38.0-nightly-2026-12-09-darwin_aarch64.tar.zst`.
Use absolute paths; an elan shim is not an unpacked toolchain.

Call `lean_diagnostics` with a project-relative path such as
`{"file":"Fixture.lean"}`. The server checks a disposable copy using native
`lake lean` under `/usr/bin/sandbox-exec`, without network access or write
access to the original workspace. It does not retry without the sandbox.
Apple marks `sandbox-exec` as deprecated. If the system sandbox or Lean version
probe is unavailable, diagnostics return `unavailable`; use Linux instead.
Use native diagnostics on approved code. A macOS process group is not a Linux
PID namespace. Use the VM for an additional isolation boundary.
A successful file diagnostic is not package proof verification.

## Package verification with Linux

A macOS MCP client can run the installed server inside a local Lima Linux VM.
The guest runs the same Bubblewrap probes, diagnostics, and kernel replay as a
Linux installation.
This adapter currently exposes `lean_verify` only on Linux, even though the
pinned nightly also supports `lake check` on macOS.
Reading the packaged skill resources does not require either toolchain.

## Prepare the guest

1. Install [Lima](https://lima-vm.io/) on the Mac.
   From this repository, run:

   ```sh
   limactl start --name=lean-mcp examples/lean-mcp.yaml
   ```

   This example uses Apple virtualization and Debian 12.
   It does not mount host folders or forward the SSH agent or application ports.

2. In the guest, install Node.js 24 or later, Git, Bubblewrap, and the unpacked
   official Linux `nightly-2026-12-09` matching the **guest** architecture.
   For Apple silicon, use `lean-4.38.0-nightly-2026-12-09-linux_aarch64.tar.zst`.
   The example below uses `/opt/lean/nightly-2026-12-09` for the unpacked release.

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
        "LEAN_PLUGIN_TOOLCHAIN=/opt/lean/nightly-2026-12-09",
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
