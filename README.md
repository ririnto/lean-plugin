# lean-mcp

`lean-mcp` runs [Lean 4](https://github.com/leanprover/lean4) file diagnostics
and verifies Lake packages over MCP stdio.
Installing `@lean-plugin/mcp` also installs the matching Lean runtime on
macOS and glibc Linux, on x64 and arm64. It includes Lean, Lake, the
kernel checker, and the core and Std libraries. No extra toolchain setup
or install script is required. Supply your project's own dependencies,
including Mathlib if you use it.

Choose the package for your workflow.

| Package | Entry point | Use |
| --- | --- | --- |
| [`lean-plugin`](https://github.com/ririnto/lean-plugin/blob/main/docs/lean-plugin.md) | Lean tools, `lean-verify`, `lean-diagnostics`, `lean-mcp` | CLI and MCP server in one installation |
| `@lean-plugin/mcp` | `lean-mcp` | MCP tools and skill resources |
| [`@lean-plugin/cli`](https://github.com/ririnto/lean-plugin/blob/main/docs/cli.md) | Lean tools, `lean-verify`, `lean-diagnostics` | Lean, Lake, isolated diagnostics and proof checks |
| [`@lean-plugin/runtime`](https://github.com/ririnto/lean-plugin/blob/main/docs/runtime.md) | `lean`, `lake`, `openRuntime()` | Native commands and a Node.js API |

The CLI and MCP server depend on the same runtime version.
Install the runtime alone to run trusted Lean or Lake commands directly.

## Versions

Use Lean `4.38.0-rc2` on both Linux and macOS.
[Lean 4.37.0][stable-check] requires Linux for sandboxed `lake check`.
The pinned release candidate includes [Seatbelt support][seatbelt] so `lean_verify`
can check packages on macOS with Lake's sandbox enabled.

Use `lean-4.38.0` for the corresponding Lean series. After verification,
the release workflow also marks the published packages as `latest`.
The `4.38.0` prefix identifies the release candidate's numeric base.
The server checks the full Lean version, including the release candidate number.

Git tags use the UTC release date and a positive sequence number,
`YYYY.M.D-seq`. Omit leading zeros from the month, day and sequence.
For example, `2026.1.2-1` gives npm and MCP version `4.38.0-2026.1.2.1`.

## Configure the server

1. On Linux, provide Bubblewrap at `/usr/bin/bwrap` and allow nested
   user namespaces. On macOS, check that
   [the native sandbox](docs/macos.md) is available.
2. Prepare a dedicated, approved Lake workspace with `lake-manifest.json` and
   `lakefile.toml` or `lakefile.lean`. Keep tokens, environment files, sockets,
   and unrelated source out of this workspace. Do not use your home directory.
3. With Node.js 24 or later, run `npm install @lean-plugin/mcp` outside the Lake
   workspace. Set your MCP client's command to the absolute path of
   `node_modules/.bin/lean-mcp`.
   Set the server's working directory to the approved Lake project root.
   Keep the project and toolchain separate, with neither inside the other.
4. Set `NODE_USE_SYSTEM_CA` to `"1"` in the MCP server environment before
   launching Node or npx. [Node.js 24.6.0 or later][system-ca] adds system
   certificates to its trusted roots for that process. This also covers
   package downloads when npx launches the server.

To launch from the approved project without a local package.json, run

```sh
NODE_USE_SYSTEM_CA=1 npx --yes --ignore-scripts @lean-plugin/mcp@lean-4.38.0
```

The server uses its startup working directory unless the host sets
`LEAN_PLUGIN_PROJECT` to an absolute path. Remove old overrides when switching
to working-directory selection. Empty and relative overrides fail. The server
never searches parent directories or reuses another project's path.
For one project, leave caller selection restricted to that directory.

Some [Agent Plugin hosts][plugin-cwd] launch stdio servers in `PLUGIN_ROOT`.
The server rejects that directory and its children as projects.
If the host cannot set the working directory, pin an approved path with
`LEAN_PLUGIN_PROJECT` or enable caller selection as shown below.

### Run the stdio server in Docker

Build from the repository root with `docker build -t lean-mcp .`.
Point your MCP client at `docker run --rm -i --network none lean-mcp`
to inspect the tools and read the guides without mounting a project.
The image starts `lean-mcp`, not the native `lean-plugin` command.

For checks, mount only an approved Lake workspace at `/project`:

```sh
docker run --rm -i --network none \
  --mount "type=bind,src=/absolute/path/to/project,dst=/project,readonly" lean-mcp
```

Paths in tool calls refer to the container, not the client machine.
Bubblewrap needs permission to create nested user namespaces as a
non-root user.
If the host blocks them, discovery works but checks return `unavailable`.
Use a supported Linux or macOS host rather than disabling isolation.

### Choose the runtime

Leave `LEAN_SYSROOT` unset for a standard npm or pnpm installation.
The server depends on an exact version of `@lean-plugin/runtime`.
The runtime installs two required module packages, `runtime.part1` and
`runtime.part2`, and selects the matching native tools through optional
dependencies.
The server checks the [pinned Lean release][release] in the sandbox.
It never searches `PATH` for Lean, runs elan, or downloads a toolchain.

On the first check, the server joins the two module archives and verifies
the result against the platform package's SHA-512 digest.
It runs the bundled `leantar` in the
sandbox and assembles the toolchain in a private directory under `/tmp`.
Allow about 3 GiB of temporary space per active server, plus space for the
project copy. Concurrent checks share the same toolchain. The server
removes it on clean shutdown.

For a project-local installation, add the server as a development dependency
in a parent directory of the Lake project. For example, run the following
in a directory that contains `package.json` and a child project at
`assets/Proof`.

```sh
pnpm add --save-dev @lean-plugin/mcp
```

Launch `node_modules/.bin/lean-mcp` with `assets/Proof` as its working
directory. Keep optional dependencies enabled. If the package manager
omits a required package or the archive fails verification, both tools
report `unavailable`. Reinstall with optional dependencies on the target
platform.

To use an existing unpacked release, set `LEAN_SYSROOT` to the absolute
directory containing `bin/lean` and `bin/lake`. An explicit override always
wins. An invalid override fails without trying another installation.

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
A host pin (`LEAN_PLUGIN_PROJECT`) always confines calls to that project
even when selection is enabled.

Lake can execute project code. Enable selection only when the host enforces
tool permissions. A path selects the target. The host must confirm execution
with the user unless an existing grant covers the requested tool and project.
The server does not add a second prompt or enable automatic approval.
Leave selection disabled if the host approves arbitrary tool calls globally.

## Connect with the MCP TypeScript SDK

To try the server with the SDK, create a separate npm project outside the Lake
workspace. This example sets a 420-second timeout for verification.

```sh
npm init -y
npm install @lean-plugin/mcp @modelcontextprotocol/client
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
      { timeout: 420_000 }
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
Both tools run project code without network access. Prepare the manifest
and any external dependencies before checking. The verifier works on a
[disposable copy](#what-a-verification-result-covers) of the Lake project.

The `lake check` phase defaults to 240 seconds.
Set `LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS` at server startup to increase it.
Use a whole number of seconds from 240 to 600.
An invalid setting prevents the server from starting.
This setting does not change diagnostics or sandbox probe limits.
Add 25 seconds to the selected limit to account for sandbox probes.
For direct tool calls, set the MCP client timeout above that sum.
Allow extra time for copying the workspace and up to 120 seconds for
the first module extraction per server process.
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
The `output` field can include local paths. For
`invalid_input`, retry with an existing project-relative file without symlink
components.

For a completed file check (`passed` or `failed`), use `diagnostics` to jump to
messages in the requested file. Each entry has a project-relative `file`, a
one-based `line`, a zero-based `column` in Unicode code points, a `severity`
(`error`, `warning`, or `information`), and a `message`. When Lean reports an
end position, `endPos` contains its `line` and `column` in the same units.
Convert columns to your editor's position encoding before navigating.

The tool returns up to 64 entries. `diagnosticsTruncated` is true if it omits
entries, clips a message at 4,096 UTF-16 code units, or skips an oversized JSON
record (over 64 KiB). Check `output` for other files and tool failures. An empty
list alone does not mean the check passed. Unavailable checks, invalid inputs,
and package verification omit both fields.

## Read the official Lean skills

Use `resources/list` to discover the bundled Lean and Mathlib guides.
Pass a listed URI to `resources/read`.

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

Each check runs in a disposable copy of the workspace. Edits during copying
can mix files from different points in time.
Symbolic links remain links, and the sandbox determines which targets can be
reached. Run verification again after editing.

For `lean_verify` and `lean-verify`, the copy excludes the project's
default `.lake/build` directory. Rebuilding can take longer. Prepared
dependencies in `.lake/packages` remain available. Diagnostics still use
the copied build products. Declare external inputs in Lake for incremental
builds, dependencies and custom layouts, including linked build trees.

The [path example](https://github.com/ririnto/lean-plugin/blob/main/examples/Paths.lean)
checks a file generated by the
[installed consumer test](https://github.com/ririnto/lean-plugin/blob/main/scripts/check-consumer.ts)
from the plugin's TypeScript request filter. Of 18 paths, the proof
requires ten accepted entries (one root file and nine pairs of safe
directory components). Each must be relative and contain no `..`
component. Replacing one entry with a parent traversal must fail
verification even after a successful `lake build`. The proof covers those
observations alone. It cannot establish how the filter handles all strings
or where a symbolic link resolves.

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

From the repository root, install dependencies with `bun install --frozen-lockfile`.
Run `bun run check` for Markdownlint, TypeScript,
Ultracite, and tests. The tests run in temporary Lake workspaces.
To verify your own package, use [`lean_verify`](#tools).

The source test suite uses an explicit toolchain for reproducible checks.
Proof tests skip if `LEAN_SYSROOT` is unset or Linux cannot start Bubblewrap.
The suite can still pass. For the host checks in `.github/workflows/check.yaml`,
set `LEAN_SYSROOT` to the absolute path of the
[unpacked Lean release](#choose-the-runtime) for your OS.

- Linux (`linux-proof`): With working Bubblewrap, run
  `bun run --parallel check:markdownlint-cli2 check:typecheck check:ultracite`
  followed by
  `node scripts/check-linux-proof.ts`. This script runs the full test suite
  and fails if a required case is missing or skipped.
- macOS (`macos-proof`): With the [native sandbox](docs/macos.md),
  run `bun run check`. Confirm that `accepts a valid proof` and
  `rejects a proof with sorry` both passed rather than skipped.

[editor]: https://marketplace.visualstudio.com/items?itemName=leanprover.lean4
[plugin-cwd]: https://github.com/openai/codex/blob/753549cc325cec9b21b912e761f3fb96505b57e9/codex-rs/codex-mcp/src/agent_plugin_config.rs#L217-L230
[release]: https://github.com/leanprover/lean4/releases/tag/v4.38.0-rc2
[seatbelt]: https://github.com/leanprover/lean4/pull/16739
[skills]: https://github.com/leanprover/skills/tree/7d3da0282e7b724b07620e45cf212f2e05e19334
[stable-check]: https://github.com/leanprover/lean4/blob/v4.37.0/src/lake/Lake/CLI/Check.lean#L898-L915
[system-ca]: https://nodejs.org/docs/latest-v24.x/api/cli.html#node_use_system_ca1
