import { readFile } from "node:fs/promises";

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

import { diagnosticFields } from "./diagnostics.ts";
import type { runLean } from "./verifier.ts";

const verificationResourceUri = "ui://lean-plugin/verification";
const verificationMimeType = "text/html;profile=mcp-app";
const resultSchema = z.object({
  status: z.enum(["failed", "invalid_input", "passed", "unavailable"]),
  output: z.string()
});
const toolResult = (result: z.infer<typeof resultSchema>): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(result) }],
  structuredContent: result,
  isError: result.status !== "passed"
});

export const registerLeanTools = (server: McpServer, check: typeof runLean) => {
  const registerDocument = (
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
      name,
      `lean-skill:///${name}/SKILL.md`,
      new URL(`../dist/lean-skills/skills/${name}/SKILL.md`, import.meta.url),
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
        "Elaborate one project-relative Lean source file in the approved Lake workspace. Diagnostics use project-relative files, one-based lines and zero-based Unicode code point columns. Check diagnosticsTruncated before treating the list as complete. A successful result is not proof verification. The Lake diagnostics phase has a fixed 120-second limit. Set the client timeout to also cover workspace copying and the Lean version probe.",
      title: "Check Lean file diagnostics",
      inputSchema: z.strictObject({
        file: z
          .string()
          .min(1)
          .describe(
            "Path to a .lean file relative to the approved project root."
          )
      }),
      outputSchema: resultSchema.extend(diagnosticFields.partial().shape)
    },
    async ({ file }, { mcpReq }) =>
      toolResult(await check({ kind: "diagnostics", file }, mcpReq.signal))
  );

  registerDocument(
    "lean-verification",
    verificationResourceUri,
    new URL("../assets/verification.html", import.meta.url),
    { title: "Lean verification", mimeType: verificationMimeType }
  );
  server.registerTool(
    "lean_open_verification",
    {
      title: "Lean verification",
      description:
        "Open a per-thread report for manually running Lean package verification.",
      inputSchema: z.strictObject({}),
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
    () => ({
      content: [
        {
          type: "text",
          text: "Lean verification report opened. Select Verify in the app to run the sandboxed package check."
        }
      ]
    })
  );

  server.registerTool(
    "lean_verify",
    {
      title: "Verify the Lean package",
      description:
        "Check the approved Lake package's default targets and report the results of sandboxed kernel replay and standard-axiom checks. The Lake check phase defaults to 240 seconds and can be set to 240–600 seconds at server startup with LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS. Set the client timeout above the selected limit plus 25 seconds for sandbox probes, and allow additional time for workspace copying.",
      inputSchema: z.strictObject({}),
      outputSchema: resultSchema
    },
    async (_, { mcpReq }) =>
      toolResult(await check({ kind: "verify" }, mcpReq.signal))
  );
};
