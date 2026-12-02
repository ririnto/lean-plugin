import { readFile } from "node:fs/promises";

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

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
  server.registerResource(
    "lean-verification",
    verificationResourceUri,
    {
      title: "Lean verification",
      mimeType: verificationMimeType
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: verificationMimeType,
          text: await readFile(
            new URL("../assets/verification.html", import.meta.url),
            "utf-8"
          )
        }
      ]
    })
  );

  server.registerTool(
    "lean_open_verification",
    {
      title: "Lean verification",
      description:
        "Open a per-thread report for manually running Lean package verification.",
      inputSchema: z.object({}),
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
    "lean_diagnostics",
    {
      description:
        "Elaborate one project-relative Lean source file in the approved Lake workspace. A successful result is not proof verification. The Lake diagnostics phase has a fixed 120-second limit. Set the client timeout to also cover workspace copying and the Lean version probe.",
      inputSchema: z.object({ file: z.string().min(1) }),
      outputSchema: resultSchema
    },
    async ({ file }, { mcpReq }) =>
      toolResult(await check({ kind: "diagnostics", file }, mcpReq.signal))
  );

  server.registerTool(
    "lean_verify",
    {
      description:
        "Check the approved Lake package's default targets and report the results of sandboxed kernel replay and standard-axiom checks. The Lake check phase defaults to 240 seconds and can be set to 240–600 seconds at server startup with LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS. Set the client timeout above the selected limit plus 25 seconds for sandbox probes, and allow additional time for workspace copying.",
      inputSchema: z.object({}),
      outputSchema: resultSchema
    },
    async (_, { mcpReq }) =>
      toolResult(await check({ kind: "verify" }, mcpReq.signal))
  );
};
