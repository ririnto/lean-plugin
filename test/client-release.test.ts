import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  rename
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import plugin from "../package.json" with { type: "json" };
import { leanBaseVersion } from "../packages/runtime/src/lean-version.ts";
import { packMain } from "../scripts/pack-main.ts";

const packages = ["cli", "mcp", "root"] as const;
const archives = [
  "lean-plugin-cli.tgz",
  "lean-plugin-mcp.tgz",
  "lean-plugin.tgz"
];
const builds = ["linux", "macos", "linux-arm64", "macos-x64"] as const;
type Client = (typeof packages)[number];
type Published = "absent" | "exact" | "conflict" | "unknown";

const model = ({
  selected,
  initial,
  platforms,
  artifacts,
  interrupt,
  rootFirst = false
}: {
  selected: readonly Client[];
  initial: ReadonlyMap<Client, Published>;
  platforms: readonly string[];
  artifacts: readonly string[];
  interrupt: number;
  rootFirst?: boolean;
}) => {
  const published = new Map(initial);
  const aliases = new Set<Client>();
  const verified = new Set<Client>();
  const scoped = ["cli", "mcp"] as const;
  const groups = rootFirst
    ? [["root"] as const, scoped]
    : [scoped, ["root"] as const];
  const trace: string[] = [];
  const violations: string[][] = [];
  const writes: string[] = [];
  let remaining = interrupt;

  const write = (operation: string, client: Client) => {
    trace.push(`${operation} ${client}`);
    writes.push(`${operation} ${client}`);
    if (client === "root" && (!verified.has("cli") || !verified.has("mcp"))) {
      violations.push([...trace]);
    }
  };

  const interrupted = () => {
    remaining -= 1;
    return remaining === 0;
  };

  const attempt = () => {
    verified.clear();
    if (
      platforms.some((status) => status !== "success") ||
      artifacts.some((status) => status !== "exact") ||
      packages.some((client) => {
        const state = published.get(client);
        return (
          state === "conflict" ||
          state === "unknown" ||
          (state !== "exact" && !selected.includes(client))
        );
      })
    ) {
      return false;
    }
    trace.push("preflight");
    for (const group of groups) {
      for (const client of group) {
        if (published.get(client) === "absent") {
          write("publish", client);
          published.set(client, "exact");
          if (interrupted()) {
            return true;
          }
        }
        verified.add(client);
        trace.push(`verify ${client}`);
        if (interrupted()) {
          return true;
        }
      }
      for (const client of group) {
        if (selected.includes(client) && !aliases.has(client)) {
          write("promote", client);
          aliases.add(client);
          if (interrupted()) {
            return true;
          }
        }
      }
    }
    return false;
  };

  if (attempt()) {
    trace.push("retry");
    attempt();
  }
  return { aliases, violations, writes };
};

const selections: Client[][] = [[]];
for (const client of packages) {
  selections.push(...selections.map((set) => [...set, client]));
}
selections.shift();

await test("bounds client release ordering, failure and same-run retry for every nonempty package selection", () => {
  const platforms = builds.map(() => "success");
  const artifacts = packages.map(() => "exact");
  for (const selected of selections) {
    const initial = new Map<Client, Published>(
      packages.map((client) => [
        client,
        selected.includes(client) ? "absent" : "exact"
      ])
    );
    for (const [index, platform] of builds.entries()) {
      for (const result of ["failure", "cancelled", "skipped", "missing"]) {
        assert.deepEqual(
          model({
            selected,
            initial,
            platforms: platforms.with(index, result),
            artifacts,
            interrupt: 0
          }).writes,
          [],
          `${platform}: ${result}`
        );
      }
    }
    for (const [index, client] of packages.entries()) {
      for (const result of ["missing", "mismatched", "extra", "stale"]) {
        assert.deepEqual(
          model({
            selected,
            initial,
            platforms,
            artifacts: artifacts.with(index, result),
            interrupt: 0
          }).writes,
          [],
          `${client}: ${result}`
        );
      }
    }
    for (const client of packages) {
      for (const invalid of ["conflict", "unknown"] as const) {
        assert.deepEqual(
          model({
            selected,
            initial: new Map(initial).set(client, invalid),
            platforms,
            artifacts,
            interrupt: 0
          }).writes,
          []
        );
      }
    }
    const scoped = selected.filter((client) => client !== "root");
    for (let interrupt = 0; interrupt <= 9; interrupt += 1) {
      const state = model({
        selected,
        initial,
        platforms,
        artifacts,
        interrupt
      });
      assert.deepEqual(state.violations, []);
      assert.deepEqual(state.aliases, new Set(selected));
      assert.deepEqual(state.writes, [
        ...scoped.map((client) => `publish ${client}`),
        ...scoped.map((client) => `promote ${client}`),
        ...(selected.includes("root") ? ["publish root", "promote root"] : [])
      ]);
    }
  }
  const counterexample = model({
    selected: packages,
    initial: new Map(packages.map((client) => [client, "absent"])),
    platforms,
    artifacts,
    interrupt: 0,
    rootFirst: true
  });
  assert.deepEqual(counterexample.violations[0], ["preflight", "publish root"]);
});

const jobSchema = z.object({
  if: z.string().optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  "runs-on": z.string().optional(),
  strategy: z.unknown().optional(),
  steps: z
    .array(
      z.object({
        name: z.string().optional(),
        id: z.string().optional(),
        if: z.string().optional(),
        run: z.string().optional(),
        env: z.record(z.string(), z.string()).optional()
      })
    )
    .optional()
});
const workflow = z
  .object({
    concurrency: z.object({
      group: z.literal("publish-lean-plugin"),
      "cancel-in-progress": z.literal(false)
    }),
    jobs: z.record(z.string(), jobSchema)
  })
  .parse(
    JSON.parse(
      execFileSync(
        "bun",
        [
          "-e",
          "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))",
          fileURLToPath(
            new URL("../.github/workflows/publish.yaml", import.meta.url)
          )
        ],
        { encoding: "utf-8" }
      )
    )
  );

await test("runs client writes in a single Linux publisher after successful checks and preflight", () => {
  const mutation =
    /\bnpm (?:publish|dist-tag add)\b|\.github\/scripts\/(?:npm-release\.ts promote|runtime-release\.ts publish)\b/u;
  assert.deepEqual(
    Object.entries(workflow.jobs)
      .filter(
        ([, job]) =>
          job.steps?.some(({ run }) => mutation.test(run ?? "")) === true
      )
      .map(([id]) => id),
    ["publish"]
  );
  const publisher = workflow.jobs.publish;
  assert.match(publisher["runs-on"] ?? "", /^ubuntu-/u);
  assert.equal(publisher.strategy, undefined);
  assert.equal(publisher.needs?.includes("preflight"), true);
  assert.equal(publisher.needs?.includes("check"), true);
  assert.match(publisher.if ?? "", /!cancelled\(\)/u);
  assert.match(
    publisher.if ?? "",
    /github.event_name == 'push' && needs.release.result == 'success'\s*&&\s*needs.check.result == 'success'\s*&&\s*needs.preflight.result == 'success'/u
  );
  const steps = publisher.steps ?? [];
  for (const [approval, operation] of [
    ["root-ready", "npm publish ./lean-plugin.tgz"],
    ["root-promotable", "npm-release.ts promote"]
  ]) {
    const gate = steps.findIndex(({ id }) => id === approval);
    const write = steps.findIndex(
      (step) =>
        step.run?.includes(operation) === true &&
        step.if?.includes(`steps.${approval}.outcome == 'success'`) === true
    );
    assert.ok(gate !== -1 && write > gate);
    assert.match(steps[gate].run ?? "", /require-root-dependencies/u);
    for (const client of ["cli", "mcp"]) {
      const checkId = `check-${client}`;
      const dependency = `dependency-${client}`;
      assert.equal(
        steps[gate].env?.[`${client.toUpperCase()}_VERIFIED`],
        `\${{ steps.${checkId}.outcome == 'success' || steps.${dependency}.outcome == 'success' }}`
      );
      for (const id of [checkId, dependency]) {
        const check = steps.findIndex((step) => step.id === id);
        assert.ok(check !== -1 && check < gate);
      }
    }
  }
});

await test("requires exact packed root dependencies before publication", async (context) => {
  await using fixture = await mkdtempDisposable(
    path.join(tmpdir(), "lean-client-release-")
  );
  const [cli, mcp, root] = archives.map((name) =>
    path.join(fixture.path, name)
  );
  await packMain(mcp, "npm", 60_000, cli, root);
  const tag = plugin.version
    .slice(leanBaseVersion.length + 1)
    .replace(/\.(?=\d+$)/u, "-");
  const script = fileURLToPath(
    new URL("../.github/scripts/npm-release.ts", import.meta.url)
  );
  const gate = (cliVerified: string, mcpVerified: string) =>
    spawnSync(process.execPath, [script, "require-root-dependencies"], {
      cwd: fixture.path,
      encoding: "utf-8",
      env: {
        ...process.env,
        TARBALL: "lean-plugin.tgz",
        GITHUB_REF_NAME: tag,
        GITHUB_REF: `refs/tags/${tag}`,
        VERSION: plugin.version,
        LEAN_TAG: `lean-${leanBaseVersion}`,
        CLI_VERIFIED: cliVerified,
        MCP_VERIFIED: mcpVerified
      }
    });
  const valid = gate("true", "true");
  assert.equal(valid.status, 0, valid.stderr);
  for (const [cliVerified, mcpVerified, error] of [
    ["false", "true", /CLI dependency was not verified/u],
    ["true", "false", /MCP dependency was not verified/u],
    ["", "true", /CLI dependency was not verified/u]
  ] as const) {
    const failed = gate(cliVerified, mcpVerified);
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, error);
  }
  const shelved = path.join(fixture.path, "shelved.tgz");
  await rename(cli, shelved);
  assert.equal(gate("true", "true").status, 1);
  await copyFile(mcp, cli);
  assert.equal(gate("true", "true").status, 1);
  await rename(shelved, cli);

  await context.test(
    "checks the tested archive using the Linux publisher's shell",
    {
      skip: process.platform !== "linux"
    },
    async () => {
      const extraction = workflow.jobs.preflight.steps?.find(
        ({ name }) => name === "Require all three tested client tarballs"
      )?.run;
      assert.ok(extraction !== undefined);
      const tested = path.join(fixture.path, "tested");
      const destination = path.join(fixture.path, "destination");
      await Promise.all([mkdir(tested), mkdir(destination)]);
      const zip = path.join(tested, "artifact.zip");
      const extract = (digest: string) =>
        spawnSync("sh", ["-e", "-c", extraction], {
          encoding: "utf-8",
          env: {
            ...process.env,
            DIGEST: digest,
            RUNNER_TEMP: fixture.path,
            GITHUB_WORKSPACE: destination
          }
        });
      execFileSync("zip", ["-q", zip, ...archives.slice(1)], {
        cwd: fixture.path
      });
      assert.equal(extract(hash("sha256", await readFile(zip))).status, 1);
      assert.deepEqual(await readdir(destination), []);
      execFileSync("zip", ["-q", zip, ...archives], { cwd: fixture.path });
      const digest = hash("sha256", await readFile(zip));
      assert.equal(extract("0".repeat(64)).status, 1);
      assert.deepEqual(await readdir(destination), []);
      const extracted = extract(digest);
      assert.equal(extracted.status, 0, extracted.stderr);
      const unpacked = await readdir(destination);
      assert.deepEqual(unpacked.toSorted(), archives);
      await Promise.all(
        archives.map(async (archive) => {
          assert.deepEqual(
            await readFile(path.join(destination, archive)),
            await readFile(path.join(fixture.path, archive))
          );
        })
      );
    }
  );
});
