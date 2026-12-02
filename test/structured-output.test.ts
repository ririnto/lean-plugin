import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { installPackage } from "./support/install.ts";
import { checkTool, withInstalledClient } from "./support/mcp.ts";
import { probeSandbox } from "./support/sandbox.ts";

const { LEAN_PLUGIN_TOOLCHAIN = "" } = process.env;
const proofSkip =
  process.platform === "linux" && LEAN_PLUGIN_TOOLCHAIN !== ""
    ? (() => {
        const probe = probeSandbox();
        return probe.status === 0
          ? false
          : `Bubblewrap cannot start: ${probe.error?.message ?? (probe.stderr.trim() || `status ${probe.status}, signal ${probe.signal}`)}`;
      })()
    : "Lean checks require Linux and LEAN_PLUGIN_TOOLCHAIN.";

await test(
  "the installed tools advertise and return structured Lean results",
  { skip: proofSkip, timeout: 750_000 },
  async (context) => {
    const consumer = await mkdtemp(path.join(tmpdir(), "lean-plugin-output-"));
    const project = path.join(consumer, "project");
    context.after(async () => {
      await rm(consumer, { recursive: true, force: true });
    });
    await mkdir(project);
    await Promise.all([
      writeFile(
        path.join(project, "lean-toolchain"),
        "leanprover/lean4:v4.36.0\n"
      ),
      writeFile(
        path.join(project, "lakefile.toml"),
        'name = "Fixture"\ndefaultTargets = ["Fixture"]\n\n[[lean_lib]]\nname = "Fixture"\n'
      ),
      writeFile(
        path.join(project, "lake-manifest.json"),
        '{"version":"1.2.0","packagesDir":".lake/packages","packages":[],"name":"Fixture","lakeDir":".lake"}\n'
      ),
      writeFile(
        path.join(project, "Fixture.lean"),
        "theorem identity (n : Nat) : n = n := rfl\n"
      )
    ]);
    const executable = await installPackage(consumer);
    await withInstalledClient(
      {
        name: "lean-plugin-output-test",
        transport: {
          command: process.execPath,
          args: [executable],
          env: {
            LEAN_PLUGIN_PROJECT: project,
            LEAN_PLUGIN_TOOLCHAIN
          }
        }
      },
      async (client) => {
        await context.test("returns a structured passed result", async () => {
          const result = await checkTool(client, "Fixture.lean");
          assert.equal(result.status, "passed", result.output);
        });
        await context.test("returns a structured failed result", async () => {
          await writeFile(
            path.join(project, "Fixture.lean"),
            "theorem falseClaim : False := sorry\n"
          );
          const result = await checkTool(client);
          assert.equal(result.status, "failed", result.output);
        });
      }
    );
  }
);
