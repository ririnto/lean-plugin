import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const run = {
  id: 49_435_320_650,
  head_branch: "2026.12.15-2",
  head_sha: "a".repeat(40)
};
const digest = "b".repeat(64);
const linux = {
  name: "check / linux-proof",
  run_id: run.id,
  head_sha: run.head_sha,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  started_at: "2026-12-15T01:07:08Z",
  completed_at: "2026-12-15T01:10:40Z"
};
const macos = { ...linux, name: "check / macos-proof" };
const arm = { ...linux, name: "check / linux-arm64-proof" };
const intel = { ...linux, name: "check / macos-x64-proof" };
const upload = {
  id: 16_831_690_745,
  name: "lean-plugin-clients",
  expired: false,
  created_at: "2026-12-15T01:10:38Z",
  digest: `sha256:${digest}`,
  workflow_run: run
};
const retry = {
  ...linux,
  run_attempt: 2,
  started_at: "2026-12-15T01:20:00Z",
  completed_at: "2026-12-15T01:25:00Z"
};
const jobsPage = (...jobs: unknown[]) => ({ jobs, total_count: jobs.length });
const artifactsPage = (...artifacts: unknown[]) => ({
  artifacts,
  total_count: artifacts.length
});

const gate = (pages: unknown[], attempt = 1) => {
  const result = spawnSync(
    "jq",
    [
      "-ers",
      "--arg",
      "id",
      String(run.id),
      "--arg",
      "tag",
      run.head_branch,
      "--arg",
      "commit",
      run.head_sha,
      "--argjson",
      "attempt",
      String(attempt),
      "-f",
      fileURLToPath(
        new URL("../.github/scripts/release-artifacts.jq", import.meta.url)
      )
    ],
    {
      encoding: "utf-8",
      input: pages.map((page) => JSON.stringify(page)).join("\n")
    }
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
};

await test("publishes the Linux upload from the latest successful check jobs across pages", () => {
  const replacement = {
    ...upload,
    id: upload.id + 1,
    created_at: "2026-12-15T01:24:00Z"
  };
  const result = gate(
    [
      {
        ...jobsPage(retry, {
          ...linux,
          name: "publish",
          conclusion: "in_progress"
        }),
        total_count: 6
      },
      {
        ...jobsPage(macos, arm, intel, { ...linux, conclusion: "failure" }),
        total_count: 6
      },
      { ...artifactsPage(replacement), total_count: 2 },
      { ...artifactsPage(upload), total_count: 2 }
    ],
    2
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `id=${replacement.id}\ndigest=${digest}\n`);
});

await test("rerunning only macos-proof keeps the earlier linux-proof upload", () => {
  const result = gate(
    [
      jobsPage(
        linux,
        arm,
        intel,
        { ...macos, conclusion: "failure" },
        { ...retry, name: macos.name }
      ),
      artifactsPage(upload)
    ],
    2
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `id=${upload.id}\ndigest=${digest}\n`);
});

await test("reuses a successful Linux upload when a rerun mirrors the job", () => {
  const result = gate(
    [
      jobsPage({ ...linux, run_attempt: 2 }, macos, arm, intel, linux),
      artifactsPage(upload)
    ],
    3
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `id=${upload.id}\ndigest=${digest}\n`);
});

await test("rejects missing, stale or unsuccessful checks", () => {
  for (const jobs of [
    [linux, macos, arm],
    [linux, macos, intel],
    [linux, macos, arm, { ...intel, conclusion: "failure" }]
  ]) {
    assert.notEqual(gate([jobsPage(...jobs), artifactsPage(upload)]).status, 0);
  }
  const cases = [
    ["missing Linux check", [macos]],
    ["missing macOS check", [linux]],
    ["latest Linux job did not upload", [linux, macos, retry]],
    ["Linux rerun failed", [linux, macos, { ...retry, conclusion: "failure" }]],
    [
      "macOS rerun was skipped",
      [linux, macos, { ...macos, run_attempt: 2, conclusion: "skipped" }]
    ],
    [
      "macOS rerun was cancelled",
      [linux, macos, { ...macos, run_attempt: 2, conclusion: "cancelled" }]
    ],
    [
      "macOS job has not completed",
      [linux, { ...macos, status: "in_progress" }]
    ],
    ["job belongs to another run", [linux, { ...macos, run_id: run.id + 1 }]],
    ["job tested another commit", [{ ...linux, head_sha: "other" }, macos]],
    ["job belongs to a future attempt", [{ ...linux, run_attempt: 3 }, macos]],
    ["duplicate job within one attempt", [linux, macos, linux]],
    [
      "upload matches different Linux executions",
      [
        linux,
        macos,
        { ...linux, run_attempt: 2, started_at: "2026-12-15T01:08:00Z" }
      ]
    ]
  ] as const;
  for (const [label, jobs] of cases) {
    const result = gate(
      [jobsPage(...jobs, arm, intel), artifactsPage(upload)],
      2
    );
    assert.notEqual(result.status, 0, label);
    assert.equal(result.stdout, "", label);
  }
});

await test("rejects incomplete, unexpected or invalid upload inventories", () => {
  const cases = [
    ["missing upload", artifactsPage()],
    ["duplicate artifact ID", artifactsPage(upload, upload)],
    [
      "duplicate upload within one attempt",
      artifactsPage(upload, { ...upload, id: upload.id + 1 })
    ],
    [
      "extra unknown artifact",
      artifactsPage(upload, {
        ...upload,
        id: upload.id + 1,
        name: "unexpected"
      })
    ],
    ["incomplete pagination", { ...artifactsPage(upload), total_count: 2 }],
    ["expired upload", artifactsPage({ ...upload, expired: true })],
    [
      "untracked upload",
      artifactsPage({ ...upload, created_at: "2026-12-15T01:10:41Z" })
    ],
    ["invalid ID", artifactsPage({ ...upload, id: 1.5 })],
    ["missing digest", artifactsPage({ ...upload, digest: null })],
    [
      "uppercase digest",
      artifactsPage({ ...upload, digest: `sha256:${digest.toUpperCase()}` })
    ],
    [
      "extra digest characters",
      artifactsPage({ ...upload, digest: `${upload.digest}\n` })
    ],
    [
      "artifact belongs to another run",
      artifactsPage({ ...upload, workflow_run: { ...run, id: run.id + 1 } })
    ],
    [
      "artifact belongs to another commit",
      artifactsPage({ ...upload, workflow_run: { ...run, head_sha: "other" } })
    ],
    [
      "artifact belongs to another tag",
      artifactsPage({
        ...upload,
        workflow_run: { ...run, head_branch: "other" }
      })
    ]
  ] as const;
  for (const [label, artifacts] of cases) {
    const result = gate([jobsPage(linux, macos, arm, intel), artifacts]);
    assert.notEqual(result.status, 0, label);
    assert.equal(result.stdout, "", label);
  }
});
