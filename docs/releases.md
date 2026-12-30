# Publish Lean packages

Use the [Publish workflow](../.github/workflows/publish.yaml) for packages
with a trusted publisher. [Update the runtime](#update-the-runtime) with a
manual run, then [release the clients](#update-the-cli-and-mcp-server) with
a Git tag. Linux publishing and promotion jobs handle npm writes using
GitHub Actions OIDC.

## Prepare a new package name

Use this signing path only for names that still need registration.

1. Merge the reviewed inputs. Wait for Check on that exact main commit.
   Each of the four macOS and Linux runners verifies the official asset
   digest, checks the restored modules and executables against upstream,
   and tests the packages with npm and pnpm. Each manager reinstalls
   offline, runs the standalone runtime and checks proofs through the
   CLI and MCP server.
2. Run Publish on `main`. Enter `4.38.0-rc2.1` for
   `runtime_version`, set `checked_run` to the successful main run ID and
   leave `publish_runtime` unchecked. Reuse the artifacts within three days.
   A blank run ID rebuilds and tests all four platforms.
3. Confirm the four builds used identical runtime and module tarballs.
   Publish checks all nine archives, signs one npm package URL and SHA-512
   digest per tarball, and measures each signed npm request on loopback.
   Keep each archive below 100 MiB and its signed request within the
   300 MiB budget. The registry can reject smaller requests.
   The signing run publishes GitHub attestations and
   Sigstore records. It leaves the npm registry unchanged.

Download the tested tarballs from Check and their matching
`<filename>.tgz-provenance` bundles from Publish. Match each artifact
digest, package name, version and signature to the reviewed main commit.
Use the exact signed bytes for the first publication.

| Check artifact | File | npm package |
| --- | --- | --- |
| `runtime-common` | `runtime.tgz` | `@lean-plugin/runtime` |
| `runtime-common` | `runtime.part1.tgz` | `@lean-plugin/runtime.part1` |
| `runtime-common` | `runtime.part2.tgz` | `@lean-plugin/runtime.part2` |
| `runtime-$id` | `runtime.$id.tgz` | `@lean-plugin/runtime.$id` |
| `lean-plugin-clients` | `lean-plugin-cli.tgz` | `@lean-plugin/cli` |
| `lean-plugin-clients` | `lean-plugin-mcp.tgz` | `@lean-plugin/mcp` |

Replace `$id` with one of `darwin-arm64`, `darwin-x64`,
`linux-arm64-gnu` and `linux-x64-gnu`.

## Register each new name once

npm requires an [existing package](https://docs.npmjs.com/cli/commands/npm-trust/)
before you can configure its trusted publisher. Use an authorized
maintainer account with two-factor authentication. Set `archive` and
`bundle` to the verified paths for one package.

```sh
npm publish "$archive" --access public --tag lean-4.38.0 \
  --provenance-file "$bundle" --ignore-scripts --fetch-retries=0 \
  --registry=https://registry.npmjs.org
```

Register the module and native packages before the runtime, then register
the CLI and MCP server. Check the public integrity and provenance of each
signed upload before promoting it.

Keep the early runtime, module and client previews and first native builds
intact. The signed packages use the dates in
the client manifests and the exact runtime revision from
`packages/runtime/package.json`.
An existing preview on an npm tag cannot verify a signed archive.

For each client signed on main, set the source commit, Publish run ID and
attempt from that signature. Set `TARBALL` to the matching checked file,
`lean-plugin-cli.tgz` or `lean-plugin-mcp.tgz`.

```sh
export INITIAL_SOURCE_SHA="$source_sha"
export INITIAL_RUN_ID="$run_id"
export INITIAL_ATTEMPT="$attempt"
TARBALL="$archive" node .github/scripts/npm-release.ts check-initial
```

The verifier compares the public bytes, package metadata, Lean tag,
certificate, signed workflow, commit, run and attempt. It never writes to
npm. If npm already assigned `latest` to a preview on first registration,
verify the signed version before moving that tag.

Configure a [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
for each name in this repository with workflow `publish.yaml`. Leave the
environment empty and allow direct publishing and
[dist-tag management](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).
Subsequent releases use GitHub Actions OIDC.

## Update the runtime

Keep the full upstream version, including the nightly date or release
candidate number, in the runtime manifests under `packages/`.
To correct a published package without changing Lean, give the set a new
revision
such as `4.38.0-rc2.1`.

Set `checked_run` to the successful Check run on the current main commit,
enter the exact `runtime_version` and select `publish_runtime`.
The workflow verifies the complete archive set before submission.
Module and native packages submit and check independently.
The integrated runtime waits for their public bytes and provenance to pass.
Promotion and its read-only check follow the same dependency order.

If npm has only a registration stub under `latest`, the workflow accepts
that initial state. npm may replace the stub on the first direct publish
or keep it until promotion. The workflow leaves pending submissions alone.

## Pack the clients locally

Install Node.js 24 and Bun 1.5.0. Run these commands from the workspace root.
The CLI and MCP server own their source in `apps/cli/src` and `apps/mcp/src`.
Both clients build with the private verification sources in
`packages/verification/src`.
The release workflow does not publish that workspace package.
The runtime builds separately from `packages/runtime/src`.
The root manifest packages only the command forwarders to the scoped clients.

```sh
bun install --frozen-lockfile
bun scripts/pack-main.ts /tmp/lean-plugin-mcp.tgz /tmp/lean-plugin-cli.tgz /tmp/lean-plugin.tgz
```

## Update the CLI and MCP server

1. Choose a UTC tag in `YYYY.M.D-seq` format with a positive daily sequence
   and no leading zeroes. Check the version with
   `node scripts/release-version.ts "$tag" --json`.
2. Update only the packages you plan to release.
   The root manifest controls `lean-plugin`.
   The manifests in `apps/cli` and `apps/mcp` control the scoped packages.
   Use the same release tag for all client versions selected in one release.
   Confirm that npm trusts this repository's
   `publish.yaml` for the package and set the repository variable
   `LEAN_PLUGIN_TRUSTED_PUBLISHER` to `true`.
3. Merge the matching version through review. Push the tag at the current
   main commit when authorized. Keep both refs unchanged until verification
   finishes.
4. All four platform jobs verify the existing published runtime. The publisher
   checks job history as evidence and compares the three tarballs from
   `linux-proof`'s `lean-plugin-clients` artifact with a clean pack of the tag.
   CLI and MCP can be submitted, checked and promoted independently under the
   permanent Lean tag. The read-only check verifies contents, dependencies,
   signatures and the submitting workflow before promotion moves `latest`.
   Integrated publication and promotion wait for both exact scoped dependencies.
   An unchanged dependency must match the tested archive and carry provenance
   from its earlier release. A check retry never submits a package.
   npm makes each version and tag update visible separately.

## Refresh the Glama listing

The npm workflow does not publish a
[Glama release](https://glama.ai/blog/2026-03-15-how-to-make-a-release).
Sign in as the repository owner on the
[listing admin page](https://glama.ai/mcp/servers/ririnto/lean-plugin/admin).

1. Sync the repository and select the merged commit for the build.
2. Use the root [Dockerfile](../Dockerfile) and its `lean-mcp` command.
3. Remove the obsolete `LEAN_PLUGIN_TOOLCHAIN` setting and leave
   `LEAN_PLUGIN_PROJECT` optional.
4. Deploy a test build with no required environment variables.
5. Confirm that discovery reports the version in `apps/mcp/package.json`,
   the optional `project` input and the Lean skill resources.
6. Choose **Make Release** on the successful build and publish that version.

Discovery does not run Lean.
Checks require a [mounted project and nested user namespaces](../README.md#run-the-stdio-server-in-docker).

## Recover an interrupted release

Keep the checked archives and bundles. Check for delayed processing before
retrying. A missing version alone cannot prove npm rejected a submission.
For a first registration, compare each public version with its original
archive and resume with the first confirmed missing package. Stop on
different bytes or ambiguous status.

If only `macos-proof` failed, rerun failed jobs in the original client release.
When macOS succeeds, the publisher still checks the `linux-proof` upload from
its earlier successful attempt of that run. Artifacts from other runs or
commits cannot supply that evidence.

For later runtime and client releases, rerun failed jobs in the original run.
A check retry never submits a package.
An unstarted submission may retry against the original checked archive.
If a submission may have reached npm, reconcile its public bytes and
provenance before dispatching again.
The workflow skips exact published versions and stops on a mismatch or newer version.
