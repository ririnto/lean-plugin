import { readFile } from "node:fs/promises";

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

import { diagnosticFields } from "../../../packages/verification/src/diagnostics.ts";
import { invalidProject } from "../../../packages/verification/src/verifier.ts";
import type { Check } from "../../../packages/verification/src/verifier.ts";
import { selectProject } from "../../../packages/verification/src/workspace.ts";

const verificationResourceUri = "ui://lean-plugin/verification";
const projectInput = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Absolute path of a Lake project approved by the host for this call. Omit to use the host default. Run project code only under a user grant enforced by the host."
  );
const resultSchema = z.object({
  project: z.string().optional(),
  status: z.enum(["failed", "invalid_input", "passed", "unavailable"]),
  output: z.string()
});
const toolResult = (result: z.infer<typeof resultSchema>): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(result) }],
  structuredContent: result,
  isError: result.status !== "passed"
});

const registerDocument = (
  server: McpServer,
  name: string,
  uri: string,
  file: URL,
  metadata: { mimeType: string; title?: string; description?: string }
) => {
  server.registerResource(name, uri, metadata, async () => ({
    contents: [
      {
        uri,
        mimeType: metadata.mimeType,
        text: await readFile(file, "utf-8")
      }
    ]
  }));
};

export const registerLeanTools = (server: McpServer, check: Check) => {
  for (const [name, description] of Object.entries({
    "lean-bisect": "Bisect Lean toolchains to locate regressions.",
    "lean-mwe": "Reduce a Lean error to a minimal working example.",
    "lean-pr": "Prepare pull requests for the Lean 4 repository.",
    "lean-proof": "Write and refine Lean proofs.",
    "lean-setup": "Set up a clone of Lean 4 for development.",
    "mathlib-build": "Build Mathlib with the appropriate verbosity.",
    "mathlib-pr": "Prepare and manage Mathlib pull requests.",
    "mathlib-review": "Review Mathlib contributions.",
    "nightly-testing": "Understand Lean and Mathlib nightly testing."
  })) {
    registerDocument(
      server,
      name,
      `lean-skill:///${name}/SKILL.md`,
      new URL(`../../../lean-skills/skills/${name}/SKILL.md`, import.meta.url),
      { description, mimeType: "text/markdown" }
    );
  }
  if (process.platform !== "linux" && process.platform !== "darwin") {
    return;
  }
  server.registerTool(
    "lean_diagnostics",
    {
      description:
        "Elaborate one project-relative Lean source file in the approved Lake workspace. Diagnostics use project-relative files, one-based lines and zero-based Unicode code point columns. Check diagnosticsTruncated before treating the list as complete. A successful result is not proof verification. The Lake diagnostics phase has a fixed 120-second limit. Set the client timeout to also cover the first module extraction, workspace copying and the Lean version probe.",
      title: "Check Lean file diagnostics",
      annotations: { readOnlyHint: false },
      inputSchema: z.strictObject({
        project: projectInput,
        file: z
          .string()
          .min(1)
          .describe(
            "Path to a .lean file relative to the approved project root."
          )
      }),
      outputSchema: resultSchema.extend(diagnosticFields.partial().shape)
    },
    async ({ file, project }, { mcpReq }) =>
      toolResult(
        await check({ kind: "diagnostics", file, project }, mcpReq.signal)
      )
  );
  registerDocument(
    server,
    "lean-verification",
    verificationResourceUri,
    new URL("../../../../assets/verification.html", import.meta.url),
    { title: "Lean verification", mimeType: "text/html;profile=mcp-app" }
  );
  server.registerTool(
    "lean_open_verification",
    {
      title: "Lean verification",
      description:
        "Open a per-thread report for manually running Lean package verification.",
      inputSchema: z.strictObject({ project: projectInput }),
      _meta: {
        ui: {
          resourceUri: verificationResourceUri,
          visibility: ["app"]
        },
        "openai/ui": {
          entrypoints: [{ type: "thread" }]
        }
      }
    },
    async ({ project }) => {
      if (
        project !== undefined &&
        (await selectProject(project).catch(() => null)) === null
      ) {
        return toolResult(invalidProject(project));
      }
      return {
        content: [
          {
            type: "text",
            text: "Lean verification report opened. Select Verify in the app to run the sandboxed package check."
          }
        ],
        structuredContent: project === undefined ? {} : { project }
      };
    }
  );
  server.registerTool(
    "lean_verify",
    {
      title: "Verify the Lean package",
      annotations: { readOnlyHint: false },
      description:
        "Check the approved Lake package's default targets and report the results of sandboxed kernel replay and standard-axiom checks. The Lake check phase defaults to 240 seconds and can be set to 240–600 seconds at server startup with LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS. Set the client timeout above the selected limit plus 25 seconds for sandbox probes, and allow additional time for the first module extraction and workspace copying.",
      inputSchema: z.strictObject({ project: projectInput }),
      outputSchema: resultSchema
    },
    async ({ project }, { mcpReq }) => {
      const result = await check({ kind: "verify", project }, mcpReq.signal);
      const response = toolResult(result);
      if (
        project !== undefined &&
        result.project !== undefined &&
        project !== result.project
      ) {
        response._meta = {
          "lean-mcp/project": { requested: project, canonical: result.project }
        };
      }
      return response;
    }
  );
};
