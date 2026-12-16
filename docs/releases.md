# Publish Lean packages

The [Publish workflow](../.github/workflows/publish.yaml) signs the tested
archives on `main`. After the first release, use a manual run to update the
runtime and a Git tag to update the CLI and MCP server independently of Lean.

## Build and sign the first release

1. Merge the reviewed inputs. Wait for Check on that exact main commit.
   Each of the four macOS and Linux runners verifies the official asset
   digest, checks the restored modules and executables against upstream,
   and tests the packages with npm and pnpm. Each manager reinstalls
   offline, runs the standalone runtime and checks proofs through the
   CLI and MCP server.
2. Run Publish on `main`. Enter `4.38.0-nightly-2026-12-09` for
   `runtime_version`, set `checked_run` to the successful main run ID and
   leave `publish_runtime` unchecked. Reuse the artifacts within three days.
   A blank run ID rebuilds and tests all four platforms.
3. Confirm the four builds used the same runtime tarball. Publish checks
   the archives, signs one npm package URL and SHA-512 digest per tarball,
   and measures the signed npm request on loopback. Each request must fit
   the 300 MiB registry limit. This step leaves npm unchanged.

Download the tested tarballs from Check and their matching
`<filename>.tgz-provenance` bundles from Publish. Match each artifact
digest, package name, version and signature to the reviewed main commit.
Use the exact signed bytes for the first publication.

| Check artifact | File | npm package |
| --- | --- | --- |
| `runtime-common` | `runtime.tgz` | `@lean-plugin/runtime` |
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

Submit the common runtime first. Confirm its registry integrity and
provenance before registering the four native packages. The runtime needs
its matching native package to execute. Verify the installed runtime on
each platform before publishing the CLI and MCP server. For every package,
check the public tarball and signed provenance, confirm the Lean tag, then
promote the verified version with `npm dist-tag add "$name@$version" latest`.
Confirm both tags select those bytes.

Configure a [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
for each name in this repository with workflow `publish.yaml`. Leave the
environment empty and allow direct publishing and
[dist-tag management](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).
Subsequent releases use GitHub Actions OIDC.

## Update the runtime

Keep the full upstream nightly date in `runtimeVersion`. To correct a
published package without changing Lean, give the set a new revision
such as `4.38.0-nightly-2026-12-09.1`.

Use the successful main Check run with the new `runtime_version` and
select `publish_runtime`. A single job checks the complete set, publishes
missing native versions and the common runtime in sequence, then verifies
their public bytes and provenance before promoting `latest`.

## Update the CLI and MCP server

1. Choose a UTC tag in `YYYY.M.D-seq` format with a positive daily sequence
   and no leading zeroes. Check the version with
   `node scripts/release-version.ts "$tag" --json`.
2. Merge the matching version through review. Push the tag at the current
   main commit when authorized. Keep both refs unchanged until verification
   finishes.
3. All four jobs verify the existing published runtime. The workflow checks
   both tested client tarballs against a clean pack of the tagged commit.
   One job publishes both under the permanent Lean tag. It verifies their
   contents, dependencies, signatures and submitting workflow before
   moving `latest`.

## Recover an interrupted release

Keep the checked archives and bundles. Check for delayed processing before
retrying. A missing version alone cannot prove npm rejected a submission.
For a first registration, compare each public version with its original
archive and resume with the first confirmed missing package. Stop on
different bytes or ambiguous status.

For later runtime releases, reconcile each submission before dispatching
again with the same Check run. The workflow skips exact published versions
and stops on a mismatch or newer version. For the CLI and MCP server,
rerun failed jobs in the original run. Each client has a separate submission
record so a retry can verify an earlier upload and finish promotion.
