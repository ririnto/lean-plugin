# Publish Lean MCP

The [Publish workflow](../.github/workflows/publish.yaml) has two entry points.
A manual run builds or publishes the Lean runtime. A Git tag publishes the
MCP server. The server selects one of four platform packages. Each requires
the same exact version of `@lean-mcp/lean-modules`.

Each package needs a GitHub Actions [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
for this repository and `publish.yaml`. Allow direct publishing and
[dist-tag management](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).
Leave the environment empty. The workflow uses OIDC on a GitHub-hosted runner.

## Publish a runtime

Use this path when changing Lean or the packaged runtime files.
Keep the full nightly date in the version, such as
`4.38.0-nightly-2026-12-09`. If the packaging needs a correction after
publication, give `runtimeVersion` a new revision such as
`4.38.0-nightly-2026-12-09.1` and keep the upstream version unchanged.

1. Merge the reviewed runtime inputs. Check verifies the size and SHA-256
   of each official release asset on x64 and arm64 for macOS and glibc Linux.
   Each runner compares the restored modules and executables with its
   upstream files. npm and pnpm reinstall offline, run diagnostics, accept
   a valid proof and reject both a false statement and a proof using `sorry`.
2. In Publish, select `main` and enter the exact `runtime_version`.
   Set `checked_run` to the successful Check run ID for that main commit
   to reuse its artifacts within three days. Leave the ID empty to
   build and test all four targets in the manual run.
3. Leave `publish_runtime` unchecked to inspect and attest the archives.
   All four runners must have tested the same shared tarball. Publish
   compares their SHA-512 digests, checks each encoded request against
   the 300 MiB registry limit and runs a pnpm publish dry run.
4. To release, select `publish_runtime` with the same inputs. One job
   publishes missing versions in order, starting with the shared modules.
   It verifies the public bytes and provenance of all five packages before
   moving their `latest` tags. The permanent tag for Lean 4.38.0 is
   `lean-4.38.0`.

### First publication of the shared modules

npm requires an [existing package](https://docs.npmjs.com/cli/commands/npm-trust/)
to configure a trusted publisher. Only for the first release, use the
`runtime-modules` tarball from Check and the `lean-modules-provenance`
bundle from step 3. Verify the main revision and SHA-512 against the run.
The bundle signs the npm package URL and the exact tarball digest.

With a maintainer login and two-factor authentication, set `bundle` to
the downloaded bundle path and publish the tested archive once.

```sh
npm publish ./lean-modules.tgz --access public --tag lean-4.38.0 \
  --provenance-file "$bundle" --ignore-scripts --fetch-retries=0 \
  --registry=https://registry.npmjs.org
```

Confirm the public version and integrity. Configure its trusted publisher
as described above, then proceed to step 4 with the original Check run.
The job verifies and skips the published version.

## Publish the server

1. Choose a UTC tag in `YYYY.M.D-seq` format with a positive daily sequence
   and no leading zeroes. Check the version with
   `node scripts/release-version.ts "$tag" --json`.
2. Merge the matching package version through review. Push the tag at
   the current main commit when authorized. Keep main and the tag unchanged
   until verification finishes.
3. All four jobs verify and install the published runtimes and shared
   modules. The preflight compares the Linux server artifact byte for
   byte with a clean pack from the tagged commit.
4. npm publishes the server under the permanent Lean tag. The workflow
   verifies public bytes, dependencies, metadata, signed provenance and the
   submitting workflow before moving `latest`.

## Recover an interrupted run

Keep the registry state and the tested artifacts intact. Check npm for
delayed processing before retrying. A missing public version alone cannot
prove that npm rejected a submission.

For runtimes, reconcile each submitted version with the original archive.
Reuse the same Check run in a new dispatch after resolving any ambiguous
submission. Published versions must match exactly. The workflow stops on
a mismatch or a newer version.

For the server, rerun failed jobs in the original GitHub run. The workflow
checks an earlier submission without uploading it again. It can finish a
missing `latest` update or verify a completed release. Missing, expired or
ambiguous artifacts block publication.
