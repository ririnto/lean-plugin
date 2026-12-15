# Publish the Lean MCP package

Use the [Publish workflow](../.github/workflows/publish.yaml) for
`@lean-mcp/lean-mcp`. The npm trusted publisher must allow both publishing and
[dist-tag management](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing)
for this repository and `publish.yaml`. Only the Linux publisher has OIDC
permission. It uses Node.js 24.24.0 and npm 11.21.3 without an npm token.

## Release a reviewed commit

1. Choose a UTC tag in `YYYY.M.D-seq` format. Use an increasing positive daily
   sequence and omit leading zeroes. Check the version with
   `node scripts/release-version.ts "$tag" --json`.
2. Merge the matching package version through review. Push the new tag at
   the current main commit when authorized. Keep main and the tag unchanged
   until verification finishes.
3. Confirm that the `linux-proof` and `macos-proof` jobs both pass.
   Linux supplies the single platform-neutral tarball. The read-only preflight
   checks the upload against the successful job and compares its contents
   byte for byte with a clean pack of the same commit.

npm publishes the immutable version under its permanent Lean tag first.
For the supported `4.38.0-nightly-2026-12-09` distribution, that tag is
`lean-4.38.0`. The package has no platform-specific child packages.
The publisher compares the public bytes, metadata and integrity, verifies
the signed provenance against the submitting workflow and commit, and
checks the Lean tag before moving `latest`. These writes are separate.
Avoid concurrent manual dist-tag changes.

## Recover an interrupted run

Inspect the failure before re-running failed jobs in the original GitHub run.
The workflow can reuse a successful sibling from an earlier attempt at the
same commit while its artifact remains available. A missing, expired or
ambiguous upload blocks publication.

If a submission might have reached npm, the job checks the original version,
bytes and provenance instead of submitting again. It can finish a missing
`latest` update or verify an already completed release. If npm never confirms
the submission, reconcile the run and registry before planning another
release. A missing public version alone cannot disprove acceptance.
