# Lean plugin

Run Lean file diagnostics and verify a Lake package through MCP stdio.
The npm package provides the MCP adapter for [Lean 4](https://github.com/leanprover/lean4).
The package does not ship or download any of the following:

- Lean
- Mathlib
- Project dependencies

## Configure the server

1. Install the [pinned official Lean nightly][release] for the server OS.

   - On Linux, install Bubblewrap at `/usr/bin/bwrap`.
   - On macOS, use the [official macOS release][release].
     File diagnostics run natively with `/usr/bin/sandbox-exec`.
   - Use the unpacked release directory, not an elan shim.

2. Prepare one approved Lake workspace and its manifest.

   - Do this before allowing the adapter to run.
   - Checks cannot run when `LEAN_PLUGIN_PROJECT` resolves to the home directory.
     This includes symbolic links that resolve to the home directory.
     The server returns `unavailable` for these paths.
     Choose a separate approved Lake workspace.
     Set `LEAN_PLUGIN_PROJECT` to the workspace's absolute path.
   - Keep these items out of the workspace:

     - Tokens
     - Environment files
     - Sockets
     - Unrelated source

3. Install the package with Node.js 24 or later.

   - Configure your MCP client to start the installed `lean-plugin` executable.
   - Set these environment variables:

     - Set `LEAN_PLUGIN_PROJECT` to the approved Lake workspace root.
       Use an absolute path such as `/srv/lean/proof-project`.
       The workspace contains `lake-manifest.json`.
       It also contains either `lakefile.toml` or `lakefile.lean`.
     - Set `LEAN_PLUGIN_TOOLCHAIN` to the unpacked release for the server OS.
       Use an absolute path such as `/opt/lean/nightly-2026-12-09`.
       The release directory contains `bin/lean` and `bin/lake`.
   - Use distinct real paths after resolving symbolic links.
   - Neither directory can contain the other.
   - For elan, set the project’s `lean-toolchain` file to
     `leanprover/lean4:nightly-2026-12-09`.

This example uses the MCP TypeScript SDK to connect over stdio.
It runs verification with a 300-second client timeout.
Create a local npm package and install both dependencies in it.

```sh
npm init -y
npm install @ririnto/lean-plugin @modelcontextprotocol/client
npm pkg set 'scripts.verify-lean=node lean-client.mjs'
```

Replace both path placeholders with absolute paths.
Save the example as `lean-client.mjs` in the local npm package.

```js
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client({ name: "lean-client", version: "1.0.0" });

try {
  await client.connect(
    new StdioClientTransport({
      command: "lean-plugin",
      env: {
        LEAN_PLUGIN_PROJECT: "<approved Lake workspace root>",
        LEAN_PLUGIN_TOOLCHAIN: "<unpacked Lean nightly root>"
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

Run the npm script so npm puts the local `lean-plugin` executable on `PATH`.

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
Verification requires the pinned nightly and OS-level isolation.
Linux uses Bubblewrap and macOS uses Seatbelt.
See [macOS setup](docs/macos.md) for a native configuration and a VM option.
Both Linux and macOS expose the verification report and run `lean_verify`.
Other platforms provide only the skill resources.
The server OS, not the MCP client OS, determines which tools appear.
The server does not disable the sandbox for proof verification.

## Tools

- While editing a file, use `lean_diagnostics` with a project-relative `.lean`
  path in `file`.
- Before relying on a proof, use `lean_verify` with `{}`.
  It checks package targets, not a file selected by the caller.
  The tools reject unrecognized argument names rather than ignoring them.

Diagnostics return Lake's elaboration messages for that file.
A successful diagnostic check proves no theorem.
Verification uses Lake to replay the default targets' proofs against the kernel.
It also checks standard axioms on those targets.

For schema-valid calls, both tools return `status` and `output`
in `structuredContent`.
Malformed arguments produce a validation error before a check starts.
They advertise the result schema in `tools/list`.
The single MCP text item in `content[0].text` carries the same result as JSON.
The outer MCP result sets `isError` to `true` for every status except `passed`.
Read `status` to distinguish a rejected check from an unavailable verifier.

The MCP client receives `output` text, which can include local paths.
A path printed by Lean or Lake can be a copied symbolic link's target.

| Status | Reading and action |
| --- | --- |
| `passed` | Use the successful result within the requested check's scope. |
| `failed` | Read `output` to fix what Lean or Lake rejected before retrying. |
| `unavailable` | Restore the required environment before rerunning the check. |
| `invalid_input` | Retry with an eligible project-relative `.lean` file. |

`lean_diagnostics` rejects any requested path with a symbolic link component.
Diagnostics reject ineligible paths before checking the verifier's availability.
If the approved project is accessible, diagnostics also check the file there.

## Read the official Lean skills

Use `resources/list` to discover the bundled Lean and Mathlib guides.
Read a listed URI with `resources/read`, for example:

```js
const guide = await client.readResource({
  uri: "lean-skill:///lean-proof/SKILL.md"
});
console.log(guide.contents[0].text);
```

The server returns Markdown without running Lean or contacting GitHub.
It does not expose the bisector, minimizers, Mathlib build or cache commands,
or toolchain and GitHub administration as MCP tools.
Reading a guide does not install a skill in the client.
It does not execute the guide’s commands or verify a proof.
The tarball includes all nine `SKILL.md` files from [leanprover/skills][skills].
Find them under `dist/lean-skills/skills/`.
The upstream Apache-2.0 license is at `dist/lean-skills/LICENSE`.
The package does not include upstream plugin manifests or evaluation fixtures.

## What a verification result covers

The server makes a separate copy of the workspace for each check.
The recursive copy skips entries named `.git` and anything under them.
The copy includes existing `.lake` contents under the same rules.
Symbolic links stay links in the copy.
The sandbox determines which targets those links can reach.

Each check writes its workspace output files to its own copy.
The server removes the copy and those files when the check ends.

Each result covers the workspace copy made when the check starts.
Edits during copying can leave files from different points in time in the copy.
The result identifies no Git commit.
It provides no proof about files in the original workspace.
Run verification again to check later edits.

### Identify the copied diagnostics file

Set `LEAN_PLUGIN_DIAGNOSTICS_SHA256=1` at server startup.
This setting adds a SHA-256 digest to `lean_diagnostics` output.
The server hashes the requested file in the staged copy before it starts diagnostics.
The digest appears when the server can verify and read the staged regular file.
The digest identifies those copied file bytes alone.
Its scope excludes imports, toolchain files, and other Lean inputs.
Its scope also excludes the current workspace and an atomic snapshot.

## Thread verification report

On Linux or macOS, open **Lean verification** in a thread to see the report.
The MCP Apps host must support thread entrypoints.
Its initialization response must include the `serverTools` capability.
Select **Verify** to run `lean_verify` and see its status and output in that tab.
The report starts idle.

Select **Stop waiting** to stop the report from waiting for a response.
The server check may continue running.
The report discards any result that arrives after you stop waiting.
Reopen the report to run verification again.

[editor]: https://marketplace.visualstudio.com/items?itemName=leanprover.lean4
[release]: https://github.com/leanprover/lean4-nightly/releases/tag/nightly-2026-12-09
[skills]: https://github.com/leanprover/skills/tree/7d3da0282e7b724b07620e45cf212f2e05e19334
