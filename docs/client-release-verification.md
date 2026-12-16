# Client release verification

Run the release regression tests from the repository root after installing
dependencies.

```sh
node --test test/client-release.test.ts test/release-artifacts.test.ts
```

The client model covers each nonempty subset of CLI, MCP and integrated
package releases. For each subset it checks a single failed, cancelled,
skipped or missing platform result, a single missing, mismatched, extra or
stale archive, and a single ambiguous or conflicting immutable version. It
also checks one same-run retry after each publication, verification or
promotion boundary. The retry keeps accepted versions and already-moved
aliases, then verifies exact package identities again. The model's deliberately
incorrect root-first order produces the two-step counterexample
`preflight → publish root`.

The integration cases parse the workflow, run its Linux archive check against
an actual pack, and run the production root gate with verified, unverified,
missing and mismatched dependencies. The artifact selection tests also run
the production filter against retained Linux uploads and failed-only macOS
retry evidence. These are local tests of the release gates. Live GitHub job
scheduling, npm propagation, OIDC and registry-side operations remain outside
the model. An interruption can leave an accepted version or moved alias in the
registry between attempts.
