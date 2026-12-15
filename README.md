# lean-mcp

`lean-mcp` runs [Lean 4](https://github.com/leanprover/lean4) file diagnostics
and verifies Lake packages over MCP stdio.
The package does not ship or download any of the following:

- Lean
- Mathlib
- Project dependencies

## Versions

Use Lean `4.38.0-nightly-2026-12-09` on both Linux and macOS.
[Lean 4.37.0][stable-check] requires Linux for sandboxed `lake check`.
The pinned nightly includes [Seatbelt support][seatbelt] so `lean_verify`
can check packages on macOS with Lake's sandbox enabled.

The npm tags `latest` and `lean-4.38.0` select this release.
The `4.38.0` prefix identifies the nightly's numeric base.
The server checks the full Lean version, including the nightly date.

Git tags use the UTC release date and a positive sequence number,
`YYYY.M.D-seq`. Omit leading zeros from the month, day and sequence.
For example, `2026.1.2-1` gives npm and MCP version `4.38.0-2026.1.2.1`.

## Configure the server

1. [Install the pinned Lean nightly once](#install-lean-once) for the
   account running the MCP server. On Linux, install
   Bubblewrap at `/usr/bin/bwrap`. See [macOS setup](docs/macos.md) for native
   sandbox requirements and a Linux VM option.
2. Prepare a dedicated, approved Lake workspace with `lake-manifest.json` and
   `lakefile.toml` or `lakefile.lean`. Keep tokens, environment files, sockets,
   and unrelated source out of this workspace. Do not use your home directory.
3. With Node.js 24 or later, run `npm install @lean-mcp/lean-mcp` outside the Lake
   workspace. Set your MCP client's command to the absolute path of
   `node_modules/.bin/lean-mcp`.
   Set the server's working directory to the approved Lake project root.
   Keep the project and toolchain separate, with neither inside the other.
4. Set `NODE_USE_SYSTEM_CA` to `"1"` in the MCP server environment before
   launching Node or npx. [Node.js 24.6.0 or later][system-ca] adds system
   certificates to its trusted roots for that process. This also covers
   package downloads when npx launches the server.

The server uses its startup working directory unless the host sets
`LEAN_PLUGIN_PROJECT` to an absolute path. Remove old overrides when switching
to working-directory selection. Empty and relative overrides fail. The server
never searches parent directories or reuses another project's path.
For one project, leave caller selection restricted to that directory.

Some [Agent Plugin hosts][plugin-cwd] launch stdio servers in `PLUGIN_ROOT`.
The server rejects that directory and its children as projects.
If the host cannot set the working directory, pin an approved path with
`LEAN_PLUGIN_PROJECT` or enable caller selection as shown below.

### Install Lean once

Choose the [official release][release] for the server's Node.js platform
and architecture. Check `node -p 'process.platform + " " + process.arch'`.

| Node.js | Release archive |
| --- | --- |
| linux x64 | `lean-4.38.0-nightly-2026-12-09-linux.tar.zst` |
| linux arm64 | `lean-4.38.0-nightly-2026-12-09-linux_aarch64.tar.zst` |
| darwin x64 | `lean-4.38.0-nightly-2026-12-09-darwin.tar.zst` |
| darwin arm64 | `lean-4.38.0-nightly-2026-12-09-darwin_aarch64.tar.zst` |

Keep the archive's top-level directory directly under the host's storage root.

- Agent Plugin hosts that supply both `PLUGIN_ROOT` and `PLUGIN_DATA` use
  `$PLUGIN_DATA/lean-4.38.0-nightly-2026-12-09-linux` on Linux x64.
  Use the real, absolute data directory. Omit `LEAN_SYSROOT` entirely.
  The server never retries a missing or invalid installation under home.
- Direct sessions use `~/.local/share/lean-plugin/` as the storage root.
  A standalone `PLUGIN_DATA` has no effect on the server.

Keep plugin data separate from projects and under host control. Avoid symlinks.
To install once, run the following Bash example as the server account with
GitHub CLI, shasum, Zstandard and tar. For a plugin, export `PLUGIN_DATA` in
the setup shell with the host's actual data path. For direct sessions, unset
it. Change `release` to the archive name above without `.tar.zst` for your host.

```bash
(
  set -euo pipefail
  if [[ ${PLUGIN_DATA+x} ]]; then
    base=$PLUGIN_DATA
  else
    [[ $HOME == /* ]]
    cd -P "$HOME"
    base=$PWD/.local/share/lean-plugin
  fi
  [[ $base == /* && $base != / ]]
  mkdir -p "$base"
  cd -P "$base"
  [[ $PWD == "$base" ]]
  release=lean-4.38.0-nightly-2026-12-09-linux
  if [[ -e $release || -L $release ]]; then
    echo "Already present. Check $release before replacing it." >&2
    exit 1
  fi
  stage=$(mktemp -d .lean.XXXXXXXX)
  trap 'rm -rf "$stage"' EXIT
  repo=leanprover/lean4-nightly
  tag=nightly-2026-12-09
  asset=$release.tar.zst
  digest=$(gh api "repos/$repo/releases/tags/$tag" \
    --jq ".assets[] | select(.name == \"$asset\") | .digest")
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
  gh release download "$tag" -R "$repo" -p "$asset" -D "$stage"
  printf '%s  %s\n' "${digest#sha256:}" "$stage/$asset" | shasum -a 256 -c -
  zstd -dc "$stage/$asset" | tar -xf - -C "$stage"
  mv "$stage/$release" .
)
```

Run one setup at a time. It checks the official asset digest and moves the
complete release into place. It stops if the destination already exists.
Keep a working installation. For a partial installation, move just that
directory aside and rerun. Other versions and plugin state can coexist.

The server checks the Lean version in the sandbox. It never runs elan,
searches `PATH` for a toolchain, or downloads Lean during a request.

For a custom installation, set `LEAN_SYSROOT` to the absolute path of the
unpacked release containing `bin/lean` and `bin/lake`. An explicit setting
always wins. Empty, relative, missing or incompatible overrides fail the
check without trying another installation.

### Select a project for one call

`lean_diagnostics`, `lean_verify` and `lean_open_verification` accept an optional
absolute `project` path on the server machine. For example, these are arguments
for a file check and a package check in the same workspace.

```json
{ "project": "/srv/lean/A", "file": "Example.lean" }
```

```json
{ "project": "/srv/lean/A" }
```

By default the caller can only select the server's startup project.
A host that authorizes the user's choice of project can enable selection
once in its MCP server environment. This also works when the server starts
outside a Lake project.

```json
{ "LEAN_PLUGIN_ALLOW_PROJECT_SELECTION": "1" }
```

Pass `project` on each call that needs a different directory. No project
list is needed. Omission uses the startup default. An invalid selection
fails the call. Use an ordinary directory with a regular Lake configuration.
The server rejects project symlinks, home, root and plugin directories.
A host pin (`LEAN_PLUGIN_PROJECT`) always confines calls to that project,
including in a VM, even with selection enabled.

Lake can execute project code. Enable selection only when the host enforces
tool permissions. A path selects the target. The host must confirm execution
with the user unless an existing grant covers the requested tool and project.
The server does not add a second prompt or enable automatic approval.
Leave selection disabled if the host approves arbitrary tool calls globally.

## Connect with the MCP TypeScript SDK

To try the server with the SDK, create a separate npm project outside the Lake
workspace. This example sets a 300-second timeout for verification.

```sh
npm init -y
npm install @lean-mcp/lean-mcp @modelcontextprotocol/client
npm pkg set 'scripts.verify-lean=node lean-client.mjs'
```

Replace the workspace placeholder with an absolute path.
Save the example as `lean-client.mjs` in the local npm package.

```js
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client({ name: "lean-client", version: "1.0.0" });

try {
  await client.connect(
    new StdioClientTransport({
      command: "lean-mcp",
      cwd: "<approved Lake workspace root>",
      env: {
        NODE_USE_SYSTEM_CA: "1"
      }
    })
  );
  console.log(
    await client.callTool(
      { name: "lean_verify", arguments: {} },
      { timeout: 300_000 }
    )
  );
} finally {
  await client.close();
}
```

Run the npm script so npm puts the local `lean-mcp` executable on `PATH`.

```sh
npm run verify-lean
```

Lean core and Std are the verified default.
Mathlib support through the offline MCP is unverified.
Linux checks and macOS file diagnostics run without network access.
On macOS, `lean_verify` uses Lake’s own Seatbelt sandbox without an outer
adapter sandbox. Lake can access the network while resolving dependencies.
See [what the check copies](#what-a-verification-result-covers).
A populated `.lake/packages` alone does not verify dependency resolution.
A build cache alone does not verify dependency resolution either.

The `lake check` phase defaults to 240 seconds.
Set `LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS` at server startup to increase it.
Use a whole number of seconds from 240 to 600.
An invalid setting prevents the server from starting.
This setting does not change diagnostics or sandbox probe limits.
Add 25 seconds to the selected limit to account for sandbox probes.
For direct tool calls, set the MCP client timeout above that sum.
Allow extra time for copying the workspace.
A server-side timeout returns `unavailable`.

For local editing, use elan and the [official Lean 4 extension for VS Code][editor].
The server OS determines which tools appear. Other than Linux and macOS,
platforms serve only the skill resources.

## Tools

Use `lean_diagnostics` with a project-relative `.lean` file while editing.
A successful diagnostic check is not proof verification. Before relying on a
proof, use `lean_verify` with `{}` to replay the package's default targets in
the kernel and check their axioms.

See `tools/list` for schemas. Read `structuredContent.status` to distinguish a
Lean rejection (`failed`) from a verifier that could not check (`unavailable`).
MCP clients without structured output can read the same result as JSON text.
Checks that reach the toolchain report the canonical `project` path.
Use `output` to investigate the result; it may contain local paths. For
`invalid_input`, retry with an existing project-relative file without symlink
components.

For a completed file check (`passed` or `failed`), use `diagnostics` to jump to
messages in the requested file. Each entry has a project-relative `file`, a
one-based `line`, a zero-based `column` in Unicode code points, a `severity`
(`error`, `warning`, or `information`), and a `message`. Convert the column to
your editor's position encoding before navigating.

The tool returns up to 64 entries. `diagnosticsTruncated` is true if it omits
entries, clips a message at 4,096 UTF-16 code units, or skips an oversized JSON
record (over 64 KiB). Check `output` for other files and tool failures. An empty
list alone does not mean the check passed. Unavailable checks, invalid inputs,
and package verification omit both fields.

## Read the official Lean skills

Use `resources/list` to discover the bundled Lean and Mathlib guides.
Read a listed URI with `resources/read`, for example:

```js
const guide = await client.readResource({
  uri: "lean-skill:///lean-proof/SKILL.md"
});
console.log(guide.contents[0].text);
```

Reading a guide does not install it, execute its commands, or check a proof.
The guides come from [leanprover/skills][skills], with their Apache-2.0 license
at `dist/lean-skills/LICENSE` in the installed package.

## What a verification result covers

A check covers a disposable workspace copy, not the original workspace or a
Git commit. Edits during copying can mix files from different points in time.
Symbolic links remain links, and the sandbox determines which targets can be
reached. Run verification again after editing.

### Identify the copied diagnostics file

Set `LEAN_PLUGIN_DIAGNOSTICS_SHA256=1` at server startup.
When available, the digest covers only the requested file's copied bytes, not
its imports, toolchain, current workspace, or the other inputs Lean reads.

## Thread verification report

On Linux or macOS, open **Lean verification** in a thread to see the report.
The MCP Apps host must support thread entrypoints.
Its initialization response must include the `serverTools` capability.
Enter an approved absolute server path in **Project path (optional)**.
The host can prefill it via `ui/notifications/tool-input` or
`ui/notifications/tool-result`. Review the full path, then select **Verify**
to run `lean_verify`. Typing a path does not grant permission or start a check.
The [project selection rules](#select-a-project-for-one-call) still apply.

Leave an initially blank field untouched to use the server's startup project.
If you clear a selection, enter a path again or reopen without a selection
to use the default. The report discards results for a different project.
When the server resolves an alias, the result shows the canonical path.

Select **Stop waiting** to stop the report from waiting for a response.
The server check may continue running.
The report discards any result that arrives after you stop waiting.
Reopen the report to run verification again.

## Check the plugin from source

From the repository root, run `pnpm run check` for Markdownlint, TypeScript,
Ultracite, and tests. The tests run in temporary Lake workspaces.
To verify your own package, use [`lean_verify`](#tools).

The source test suite uses an explicit toolchain for reproducible checks.
Proof tests skip if `LEAN_SYSROOT` is unset or Linux cannot start Bubblewrap.
The suite can still pass. For the host checks in `.github/workflows/check.yaml`,
set `LEAN_SYSROOT` to the absolute path of the
[unpacked Lean nightly](#configure-the-server) for your OS.

- Linux (`linux-proof`): With working Bubblewrap, run
  `pnpm exec run-p 'check:!(test)'` followed by
  `node scripts/check-linux-proof.ts`. This script runs the full test suite
  and fails if a required case is missing or skipped.
- macOS (`macos-consumer`): With the [native sandbox](docs/macos.md),
  run `pnpm run check`. Confirm that `accepts a valid proof` and
  `rejects a proof with sorry` both passed rather than skipped.

[editor]: https://marketplace.visualstudio.com/items?itemName=leanprover.lean4
[plugin-cwd]: https://github.com/openai/codex/blob/753549cc325cec9b21b912e761f3fb96505b57e9/codex-rs/codex-mcp/src/agent_plugin_config.rs#L217-L230
[release]: https://github.com/leanprover/lean4-nightly/releases/tag/nightly-2026-12-09
[seatbelt]: https://github.com/leanprover/lean4/pull/16739
[skills]: https://github.com/leanprover/skills/tree/7d3da0282e7b724b07620e45cf212f2e05e19334
[stable-check]: https://github.com/leanprover/lean4/blob/v4.37.0/src/lake/Lake/CLI/Check.lean#L898-L915
[system-ca]: https://nodejs.org/docs/latest-v24.x/api/cli.html#node_use_system_ca1
