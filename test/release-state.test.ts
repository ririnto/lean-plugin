import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "node:test";
import timers from "node:timers/promises";

import {
  checkArtifacts,
  checkProvenance,
  checkRegistry,
  promotionState,
  submissionAttempt,
  tagWaitMs,
  waitFor
} from "../.github/scripts/release-state.ts";
import packageInfo from "../apps/mcp/package.json" with { type: "json" };
import { leanBaseVersion } from "../packages/runtime/src/lean-version.ts";
import { releaseVersion } from "../scripts/release-version.ts";

const name = "@lean-plugin/mcp";
const tag = "2026.12.14-10";
const { version, toolsTag } = releaseVersion(tag);
const predicateType = "https://slsa.dev/provenance/v1";
const previous = `${leanBaseVersion}-2026.12.14.9`;
const integrity = "sha512-matched";

await test("an unknown or newer version blocks publication even before promotion", () => {
  const tags = { latest: previous, [toolsTag]: previous };
  const pkg = {
    name,
    "dist-tags": tags,
    versions: { [previous]: { name, version: previous } }
  };
  assert.deepEqual(checkRegistry(tag, pkg, tags, undefined, name), tags);
  assert.throws(
    () => checkRegistry(tag, pkg, { latest: version }, undefined, name),
    /Inconsistent/u
  );
  assert.throws(
    () =>
      checkRegistry(
        tag,
        { ...pkg, "dist-tags": { latest: previous } },
        { latest: previous },
        undefined,
        name
      ),
    /Incomplete/u
  );
  const latest = "4.37.0-2026.12.13.1";
  const interrupted = { ...tags, latest };
  assert.throws(
    () =>
      checkRegistry(
        tag,
        {
          name,
          "dist-tags": interrupted,
          versions: { ...pkg.versions, [latest]: { name, version: latest } }
        },
        interrupted,
        undefined,
        name
      ),
    /Incomplete/u
  );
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
        tags,
        undefined,
        name
      )
    );
  }
});

await test("retry accepts the exact release on its permanent Lean tag before and after latest", () => {
  const versions = {
    [previous]: { name, version: previous },
    [version]: { name, version, dist: { integrity } }
  };
  for (const latest of [previous, version]) {
    const tags = { latest, [toolsTag]: version, other: previous };
    const pkg = { name, versions, "dist-tags": tags };
    assert.deepEqual(checkRegistry(tag, pkg, tags, integrity, name), tags);
    assert.throws(() => checkRegistry(tag, pkg, tags, "sha512-wrong", name));
    assert.throws(
      () => checkRegistry(tag, pkg, tags, undefined, name),
      /already exists/u
    );
  }
  for (const tags of [
    { latest: previous },
    { latest: previous, [toolsTag]: previous },
    { latest: version, [toolsTag]: previous },
    { latest: "unknown", [toolsTag]: version }
  ]) {
    assert.throws(() =>
      checkRegistry(
        tag,
        { name, versions, "dist-tags": tags },
        tags,
        integrity,
        name
      )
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
    submissionAttempt([{ jobs: [job(1, "skipped")] }], "Submit", 2, "publish"),
    2
  );
  for (const conclusion of ["success", "failure", "cancelled"]) {
    assert.equal(
      submissionAttempt(
        [{ jobs: [job(1, conclusion)] }, { jobs: [job(2, "skipped")] }],
        "Submit",
        3,
        "publish"
      ),
      1
    );
  }
  for (const jobs of [
    [],
    [job(1, "unknown")],
    [job(1, "failure"), job(1, "success")]
  ]) {
    assert.throws(() => submissionAttempt([{ jobs }], "Submit", 2, "publish"));
  }
  assert.throws(() =>
    submissionAttempt(
      [{ jobs: [job(1, "failure"), job(2, "success")] }],
      "Submit",
      3,
      "publish"
    )
  );
});

await test("independent publish retries ignore sibling submissions and skipped intermediate attempts", () => {
  const cli = { ...job(1, "success"), name: "publish-cli" };
  const mcp = { ...job(1, "skipped"), name: "publish-mcp" };
  const history = [
    { jobs: [cli, mcp, { ...job(2, "success"), name: "publish-cli" }] }
  ];
  assert.equal(submissionAttempt(history, "Submit", 3, "publish-mcp"), 3);
  assert.equal(
    submissionAttempt([{ jobs: [cli, mcp] }], "Submit", 3, "publish-cli"),
    1
  );
  assert.throws(() =>
    submissionAttempt([{ jobs: [cli] }], "Submit", 2, "publish-mcp")
  );
});

await test("a cancelled job that never received a runner can submit on retry", () => {
  const cancelled = {
    ...job(1, "skipped"),
    conclusion: "cancelled",
    runner_id: null,
    steps: []
  };
  assert.equal(
    submissionAttempt([{ jobs: [cancelled] }], "Submit", 2, "publish"),
    2
  );
  assert.throws(() =>
    submissionAttempt(
      [{ jobs: [{ ...cancelled, runner_id: 42 }] }],
      "Submit",
      2,
      "publish"
    )
  );
});

await test("promotion resumes when only the intended latest alias was already moved", () => {
  const verified = { latest: previous, [toolsTag]: version };
  const promoted = { ...verified, latest: version };
  assert.deepEqual(promotionState(verified, verified, version), verified);
  assert.deepEqual(promotionState(promoted, verified, version), promoted);
  assert.throws(() =>
    promotionState({ ...promoted, [toolsTag]: previous }, verified, version)
  );
  assert.throws(() =>
    promotionState({ ...verified, latest: "unexpected" }, verified, version)
  );
});

await test("verified provenance binds the exact archive to the submitting run, attempt, ref and commit", () => {
  const repository = "https://github.com/ririnto/lean-plugin";
  const ref = `refs/tags/${tag}`;
  const statement = {
    _type: "https://in-toto.io/Statement/v1",
    predicateType,
    subject: [
      {
        name: `pkg:npm/%40lean-plugin/mcp@${version}`,
        digest: { sha512: "abc" }
      }
    ],
    predicate: {
      buildDefinition: {
        internalParameters: { github: { event_name: "push" } },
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
              verificationMaterial: { certificate: { rawBytes: "YWJj" } },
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
  assert.deepEqual(
    checkProvenance(audit, tag, "abc", "commit", "123", "1", name),
    Buffer.from("abc")
  );
  const pluginAudit = structuredClone(audit);
  const [entry] = pluginAudit.verified;
  entry.name = "lean-plugin";
  entry.location = "node_modules/lean-plugin";
  assert.throws(() =>
    checkProvenance(pluginAudit, tag, "abc", "commit", "123", "1", entry.name)
  );
  entry.attestationBundles[0].bundle.dsseEnvelope.payload = Buffer.from(
    JSON.stringify({
      ...statement,
      subject: [
        { name: `pkg:npm/lean-plugin@${version}`, digest: { sha512: "abc" } }
      ]
    })
  ).toString("base64");
  assert.deepEqual(
    checkProvenance(pluginAudit, tag, "abc", "commit", "123", "1", entry.name),
    Buffer.from("abc")
  );
  const initialVersion = packageInfo.version;
  const initialStatement = structuredClone(statement);
  initialStatement.subject[0].name = `pkg:npm/%40lean-plugin/mcp@${initialVersion}`;
  initialStatement.predicate.buildDefinition.internalParameters.github.event_name =
    "workflow_dispatch";
  initialStatement.predicate.buildDefinition.externalParameters.workflow.ref =
    "refs/heads/main";
  initialStatement.predicate.buildDefinition.resolvedDependencies[0].uri = `git+${repository}@refs/heads/main`;
  const initialAudit = structuredClone(audit);
  initialAudit.verified[0].version = initialVersion;
  initialAudit.verified[0].attestationBundles[0].bundle.dsseEnvelope.payload =
    Buffer.from(JSON.stringify(initialStatement)).toString("base64");
  assert.deepEqual(
    checkProvenance(
      initialAudit,
      tag,
      "abc",
      "commit",
      "123",
      "1",
      name,
      "main"
    ),
    Buffer.from("abc")
  );
  assert.throws(() =>
    checkProvenance(initialAudit, tag, "abc", "wrong", "123", "1", name, "main")
  );
  assert.throws(() =>
    checkProvenance(
      initialAudit,
      tag,
      "abc",
      "commit",
      "123",
      "2",
      name,
      "main"
    )
  );
  assert.throws(() =>
    checkProvenance(initialAudit, tag, "abc", "commit", "123", "1", name)
  );
  assert.throws(() =>
    checkProvenance(
      initialAudit,
      tag,
      "abc",
      "commit",
      "456",
      "1",
      name,
      "main"
    )
  );
  const preview = structuredClone(initialAudit);
  preview.verified[0].version = "4.38.0-0.alpha.20261209.1";
  assert.throws(() =>
    checkProvenance(preview, tag, "abc", "commit", "123", "1", name, "main")
  );
  for (const [digest, commit, run, attempt] of [
    ["wrong", "commit", "123", "1"],
    ["abc", "wrong", "123", "1"],
    ["abc", "commit", "456", "1"],
    ["abc", "commit", "123", "2"]
  ]) {
    assert.throws(() => {
      checkProvenance(audit, tag, digest, commit, run, attempt, name);
    });
  }
  assert.throws(() => {
    checkProvenance(
      { ...audit, invalid: [statement] },
      tag,
      "abc",
      "commit",
      "123",
      "1",
      name
    );
  });
  assert.throws(() => {
    checkProvenance(audit, "2026.12.14-9", "abc", "commit", "123", "1", name);
  });
  assert.throws(() => {
    checkProvenance(
      { ...audit, verified: [] },
      tag,
      "abc",
      "commit",
      "123",
      "1",
      name
    );
  });
});

const tarball = `https://registry.npmjs.org/${name}/-/mcp-${version}.tgz`;
const url = `https://registry.npmjs.org/-/npm/v1/attestations/@lean-plugin%2fmcp@${version}`;
const metadata = { url, provenance: { predicateType } };
const bytes = Buffer.from("archive");
const proof = { predicateType, bundle: { dsseEnvelope: { payload: "e30=" } } };
const ready = () =>
  Response.json({
    attestations: [{ ...proof, predicateType: "publish" }, proof]
  });
const missing = () => new Response(null, { status: 404 });

const useClock = (context: TestContext) => {
  let now = 0;
  context.mock.method(performance, "now", () => now);
  context.mock.method(timers, "setTimeout", (ms: number) => {
    now += ms;
  });
};

await test("client artifacts can take 977 seconds to become available", async (context) => {
  useClock(context);
  const messages: string[] = [];
  context.mock.method(console, "error", (message: string) =>
    messages.push(message)
  );
  context.mock.method(globalThis, "fetch", (endpoint: string) => {
    if (endpoint === tarball) {
      return performance.now() < 900_000 ? missing() : new Response(bytes);
    }
    assert.equal(endpoint, url);
    return performance.now() < 977_000 ? missing() : ready();
  });
  await waitFor(
    name,
    async () => await checkArtifacts(version, metadata, tarball, bytes, name)
  );
  assert.equal(performance.now(), 980_000);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /tarball returned 404/u);
  assert.match(messages[1], /provenance returned 404/u);
});

const slowRead = async () => {
  await timers.setTimeout(2000);
  return "version returned 404";
};

await test("deadlines include time spent reading and keep tag waits short", async (context) => {
  useClock(context);
  await assert.rejects(
    waitFor(name, slowRead),
    /1200s .*version returned 404/u
  );
  assert.equal(performance.now(), 1_200_000);
  await assert.rejects(
    waitFor(name, slowRead, tagWaitMs),
    /300s .*version returned 404/u
  );
  assert.equal(performance.now(), 1_500_000);
  await assert.rejects(
    waitFor(name, async () => {
      await timers.setTimeout(1_201_000);
      return true as const;
    }),
    /1201s .*read exceeded deadline/u
  );
});

await test("verification waits for the exact provenance bundle after the tarball", async (context) => {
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
        useClock(subtest);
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
          async () =>
            await checkArtifacts(version, metadata, tarball, bytes, name),
          20_000
        );
        if (available) {
          assert.ok(await result);
        } else if (responses.length === 2) {
          await assert.rejects(result, /20s .*provenance returned 404/u);
        } else {
          await assert.rejects(result);
        }
        assert.equal(reads, responses.length);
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
      bytes,
      name
    )
  );
  assert.equal(request.mock.callCount(), 0);
});

await test("initial client without latest permits a newer release but cannot stand in for its verified bytes", () => {
  const initial = "4.38.0-0.alpha.20261209.1";
  const tags = { [toolsTag]: initial };
  const pkg = {
    name,
    versions: { [initial]: { name, version: initial } },
    "dist-tags": tags
  };
  assert.deepEqual(checkRegistry(tag, pkg, tags, undefined, name), tags);
  assert.throws(() => checkRegistry(tag, pkg, tags, integrity, name));
  assert.throws(() =>
    checkRegistry(
      tag,
      { ...pkg, "dist-tags": { ...tags, extra: initial } },
      { ...tags, extra: initial },
      undefined,
      name
    )
  );
});
