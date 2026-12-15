import assert from "node:assert/strict";
import { test } from "node:test";
import timers from "node:timers/promises";

import {
  checkArtifacts,
  checkProvenance,
  checkRegistry,
  submissionAttempt,
  waitFor
} from "../.github/scripts/release-state.ts";
import { releaseVersion } from "../scripts/release-version.ts";
import { leanBaseVersion } from "../src/lean-version.ts";

const name = "@lean-mcp/lean-mcp";
const tag = "2026.12.14-10";
const { version, toolsTag } = releaseVersion(tag);
const predicateType = "https://slsa.dev/provenance/v1";
const holding = `holding-${version}`;
const integrity = "sha512-matched";
const bootstrap = "2026.12.15-1";
const original = {
  name,
  version: bootstrap,
  dist: { shasum: "bebfb447536e7662f4563321aaa632e0ac566236" }
};
const held = { name, version, dist: { integrity } };

await test("only the original bootstrap release can precede a lower Lean-based version", () => {
  const tags = { latest: bootstrap };
  const pkg = { name, "dist-tags": tags, versions: { [bootstrap]: original } };
  assert.deepEqual(checkRegistry(tag, pkg, tags), tags);
  assert.throws(() =>
    checkRegistry(
      tag,
      {
        ...pkg,
        versions: { [bootstrap]: { ...original, dist: { shasum: "wrong" } } }
      },
      tags
    )
  );
  assert.throws(
    () =>
      checkRegistry(
        tag,
        { ...pkg, versions: { ...pkg.versions, [version]: held } },
        tags
      ),
    /already exists/u
  );
  assert.throws(
    () => checkRegistry(tag, pkg, { latest: version }),
    /Inconsistent/u
  );
});

await test("an unknown or newer version blocks publication even before promotion", () => {
  const previous = `${leanBaseVersion}-2026.12.14.9`;
  const tags = { latest: previous, [toolsTag]: previous };
  const pkg = {
    name,
    "dist-tags": tags,
    versions: { [previous]: { name, version: previous } }
  };
  assert.deepEqual(checkRegistry(tag, pkg, tags), tags);
  for (const prior of [
    "unknown",
    "2026.12.16-1",
    "999.0.0-2026.1.1.1",
    `${leanBaseVersion}-2026.12.14.11`,
    `${leanBaseVersion}-2026.12.15.1`,
    `${leanBaseVersion}-2026.02.01.1`
  ]) {
    assert.throws(() =>
      checkRegistry(
        tag,
        {
          ...pkg,
          versions: { ...pkg.versions, [prior]: { name, version: prior } }
        },
        tags
      )
    );
  }
});

await test("recovery requires matching integrity and allows only ordered partial promotion", () => {
  const versions = { [bootstrap]: original, [version]: held };
  for (const tags of [
    { latest: bootstrap, [holding]: version },
    { latest: bootstrap, [holding]: version, [toolsTag]: version },
    { latest: version, [holding]: version, [toolsTag]: version }
  ]) {
    const pkg = { name, versions, "dist-tags": tags };
    assert.deepEqual(checkRegistry(tag, pkg, tags, integrity), tags);
    assert.throws(() => checkRegistry(tag, pkg, tags, "sha512-wrong"));
    assert.throws(() => checkRegistry(tag, pkg, tags));
  }
  for (const tags of [
    { latest: bootstrap },
    { latest: bootstrap, [holding]: bootstrap },
    { latest: version, [holding]: version },
    { latest: "unknown", [holding]: version }
  ]) {
    assert.throws(() =>
      checkRegistry(tag, { name, versions, "dist-tags": tags }, tags, integrity)
    );
  }
});

const job = (attempt: number, conclusion: string) => ({
  name: "publish",
  run_attempt: attempt,
  conclusion: "failure",
  steps: [{ name: "Submit", conclusion }]
});

await test("rerunning a failed job never repeats a submission that may have reached npm", () => {
  assert.equal(
    submissionAttempt([{ jobs: [job(1, "skipped")] }], "Submit", 2),
    2
  );
  for (const conclusion of ["success", "failure", "cancelled"]) {
    assert.equal(
      submissionAttempt(
        [{ jobs: [job(1, conclusion)] }, { jobs: [job(2, "skipped")] }],
        "Submit",
        3
      ),
      1
    );
  }
  for (const jobs of [
    [],
    [job(1, "unknown")],
    [job(1, "failure"), job(1, "success")]
  ]) {
    assert.throws(() => submissionAttempt([{ jobs }], "Submit", 2));
  }
  assert.throws(() =>
    submissionAttempt(
      [{ jobs: [job(1, "failure"), job(2, "success")] }],
      "Submit",
      3
    )
  );
});

await test("verified provenance binds the exact archive to the submitting run, attempt, ref and commit", () => {
  const repository = "https://github.com/ririnto/lean-plugin";
  const ref = `refs/tags/${tag}`;
  const statement = {
    predicateType,
    subject: [
      {
        name: `pkg:npm/%40lean-mcp/lean-mcp@${version}`,
        digest: { sha512: "abc" }
      }
    ],
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: {
            repository,
            ref,
            path: ".github/workflows/publish.yaml"
          }
        },
        resolvedDependencies: [
          { uri: `git+${repository}@${ref}`, digest: { gitCommit: "commit" } }
        ]
      },
      runDetails: {
        metadata: {
          invocationId: `${repository}/actions/runs/123/attempts/1`
        }
      }
    }
  };
  const audit = {
    invalid: [],
    missing: [],
    verified: [
      {
        name,
        version,
        registry: "https://registry.npmjs.org/",
        location: `node_modules/${name}`,
        attestationBundles: [
          {
            predicateType,
            bundle: {
              dsseEnvelope: {
                payload: Buffer.from(JSON.stringify(statement)).toString(
                  "base64"
                )
              }
            }
          }
        ]
      }
    ]
  };
  checkProvenance(audit, tag, "abc", "commit", "123", "1");
  for (const [digest, commit, run, attempt] of [
    ["wrong", "commit", "123", "1"],
    ["abc", "wrong", "123", "1"],
    ["abc", "commit", "456", "1"],
    ["abc", "commit", "123", "2"]
  ]) {
    assert.throws(() => {
      checkProvenance(audit, tag, digest, commit, run, attempt);
    });
  }
  assert.throws(() => {
    checkProvenance(
      { ...audit, invalid: [statement] },
      tag,
      "abc",
      "commit",
      "123",
      "1"
    );
  });
  assert.throws(() => {
    checkProvenance(audit, "2026.12.14-9", "abc", "commit", "123", "1");
  });
  assert.throws(() => {
    checkProvenance(
      { ...audit, verified: [] },
      tag,
      "abc",
      "commit",
      "123",
      "1"
    );
  });
});

const tarball = `https://registry.npmjs.org/${name}/-/lean-mcp-${version}.tgz`;
const url = `https://registry.npmjs.org/-/npm/v1/attestations/@lean-mcp%2flean-mcp@${version}`;
const metadata = { url, provenance: { predicateType } };
const bytes = Buffer.from("archive");
const proof = { predicateType, bundle: { dsseEnvelope: { payload: "e30=" } } };
const ready = () =>
  Response.json({
    attestations: [{ ...proof, predicateType: "publish" }, proof]
  });
const missing = () => new Response(null, { status: 404 });

await test("holding waits for the exact provenance bundle after the tarball", async (context) => {
  const cases = [
    ["available", [ready()], true],
    ["delayed", [missing(), ready()], true],
    ["still missing", [missing(), missing()], false],
    ["registry error", [new Response(null, { status: 503 })], false],
    ["redirect", [new Response(null, { status: 302 })], false],
    ["invalid JSON", [new Response("invalid")], false],
    ["empty", [Response.json({ attestations: [] })], false],
    [
      "duplicate provenance",
      [Response.json({ attestations: [proof, proof] })],
      false
    ],
    [
      "wrong type",
      [Response.json({ attestations: [{ ...proof, predicateType: "other" }] })],
      false
    ],
    [
      "missing bundle",
      [Response.json({ attestations: [proof, { predicateType: "publish" }] })],
      false
    ],
    [
      "empty payload",
      [
        Response.json({
          attestations: [
            { predicateType, bundle: { dsseEnvelope: { payload: "" } } }
          ]
        })
      ],
      false
    ]
  ] as const;
  await Promise.all(
    cases.map(async ([label, responses, available]) => {
      await context.test(label, async (subtest) => {
        const pause = subtest.mock.method(timers, "setTimeout", async () => {});
        let reads = 0;
        subtest.mock.method(
          globalThis,
          "fetch",
          (endpoint: string, options: RequestInit) => {
            assert.equal(options.redirect, "error");
            assert.equal(options.cache, "no-store");
            assert.ok(options.signal);
            if (endpoint === tarball) {
              return new Response(bytes);
            }
            assert.equal(endpoint, url);
            reads += 1;
            return responses[reads - 1];
          }
        );
        const result = waitFor(
          name,
          async () => await checkArtifacts(version, metadata, tarball, bytes),
          2
        );
        if (available) {
          assert.ok(await result);
        } else if (responses.length === 2) {
          await assert.rejects(result, /Reconcile npm/u);
        } else {
          await assert.rejects(result);
        }
        assert.equal(reads, responses.length);
        assert.equal(pause.mock.callCount(), responses.length - 1);
      });
    })
  );
});

await test("rejects another version's attestation URL before downloading", async (context) => {
  const request = context.mock.method(globalThis, "fetch", () => {
    throw new Error("unexpected download");
  });
  await assert.rejects(
    checkArtifacts(
      version,
      { ...metadata, url: `${url}-other` },
      tarball,
      bytes
    )
  );
  assert.equal(request.mock.callCount(), 0);
});
