# Publish Lean MCP

The [Publish workflow](../.github/workflows/publish.yaml) has two entry points.
A manual run builds or publishes a Lean runtime. A Git tag publishes the
MCP server with exact optional dependencies on the four runtime packages.

Each package needs a GitHub Actions [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
for this repository and `publish.yaml`. Allow direct publishing and
[dist-tag management](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).
Leave the environment empty. The publisher uses OIDC on a GitHub-hosted
runner. It needs no npm token.

## Publish a runtime

Use this path when changing Lean or the packaged runtime files.
Keep the full nightly date in the version, such as
`4.38.0-nightly-2026-12-09`. If the packaging needs a correction after
publication, give `runtimeVersion` a new revision such as
`4.38.0-nightly-2026-12-09.1` and keep the upstream version unchanged.

1. Merge the reviewed runtime inputs. The Check workflow verifies each
   official release asset against its listed size and SHA-256 digest.
   It tests the resulting packages on x64 and arm64 for macOS and glibc
   Linux. Both npm and pnpm must install the candidate, run diagnostics,
   accept a proof and reject a proof that uses `sorry`.
2. In Publish, select `main` and enter the exact `runtime_version`.
   Set `checked_run` to the successful Check run ID for that main commit
   to reuse its four artifacts within three days. Leave the ID empty to
   build and test the four targets in the manual run.
3. Leave `publish_runtime` unchecked to inspect and attest the archives
   without publishing. To release them, select it after review.
   One job checks all four archives and runs a pnpm publish dry run.
   It then submits missing versions sequentially with signed provenance.
4. Confirm the public bytes match the tested archives. Only after all four
   match does the workflow move their `latest` tags. The permanent tag for
   Lean 4.38.0 is `lean-4.38.0`.

## Publish the server

1. Choose a UTC tag in `YYYY.M.D-seq` format with a positive daily sequence
   and no leading zeroes. Check the version with
   `node scripts/release-version.ts "$tag" --json`.
2. Merge the matching package version through review. Push the tag at
   the current main commit when authorized. Keep main and the tag unchanged
   until verification finishes.
3. All four jobs verify and install the published runtimes. They do not
   rebuild Lean. The preflight compares the Linux server artifact byte for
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
