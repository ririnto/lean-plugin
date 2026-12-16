import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY
} from "@modelcontextprotocol/server";
import { z } from "zod/v4";

const version = "2026-07-28";
const response = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      data: z.unknown().optional()
    })
    .optional()
});

export const checkModernStdio = async ({
  command,
  args,
  cwd,
  env,
  server,
  project
}: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  server: { name: string; version: string };
  project: string;
}) => {
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 300_000,
    killSignal: "SIGKILL"
  });
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  let id = 0;
  const request = async (
    method: string,
    params: Record<string, unknown>,
    protocolVersion = version
  ) => {
    id += 1;
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: protocolVersion,
            [CLIENT_CAPABILITIES_META_KEY]: {},
            [CLIENT_INFO_META_KEY]: {
              name: "lean-plugin-installed-consumer",
              version: "1.0.0"
            }
          }
        }
      })}\n`
    );
    const line = await lines.next();
    assert.ok(line.done !== true && typeof line.value === "string", method);
    const message = response.parse(JSON.parse(line.value));
    assert.equal(message.id, id, method);
    return message;
  };

  const rejectUnsupported = (unsupported: z.infer<typeof response>) => {
    assert.equal(unsupported.result, undefined);
    assert.partialDeepStrictEqual(unsupported.error, {
      code: -32_022,
      data: { requested: "1900-01-01" }
    });
    const { supported } = z
      .object({ supported: z.array(z.string()) })
      .parse(unsupported.error?.data);
    assert.ok(supported.includes(version));
  };

  const check = async () => {
    try {
      await once(child, "spawn");
      rejectUnsupported(await request("server/discover", {}, "1900-01-01"));
      const discover = await request("server/discover", {});
      assert.equal(discover.error, undefined);
      assert.partialDeepStrictEqual(discover.result, {
        resultType: "complete",
        _meta: {
          [SERVER_INFO_META_KEY]: { name: server.name, version: server.version }
        }
      });
      const { supportedVersions } = z
        .object({ supportedVersions: z.array(z.string()) })
        .parse(discover.result);
      assert.ok(supportedVersions.includes(version));

      const list = await request("tools/list", {});
      assert.equal(list.error, undefined);
      const { tools } = z
        .object({ tools: z.array(z.object({ name: z.string() })) })
        .parse(list.result);
      assert.deepEqual(tools.map(({ name }) => name).toSorted(), [
        "lean_diagnostics",
        "lean_open_verification",
        "lean_verify"
      ]);

      const diagnostic = await request("tools/call", {
        name: "lean_diagnostics",
        arguments: { file: "Example.lean" }
      });
      assert.equal(diagnostic.error, undefined);
      assert.partialDeepStrictEqual(diagnostic.result, {
        resultType: "complete",
        isError: false,
        structuredContent: { project, status: "passed", output: "3" }
      });

      const unsupported = await request("tools/list", {}, "1900-01-01");
      if (unsupported.error === undefined) {
        assert.deepEqual(unsupported.result, list.result);
        console.log(
          "The SDK served an unsupported revision after discovery. See https://github.com/modelcontextprotocol/typescript-sdk/issues/3179"
        );
      } else {
        rejectUnsupported(unsupported);
      }
    } finally {
      child.stdin.end();
    }
    assert.deepEqual(
      await lines.next(),
      { value: undefined, done: true },
      "Unexpected MCP stdout"
    );
  };

  try {
    const [exit, checked] = await Promise.allSettled([closed, check()]);
    if (checked.status === "rejected") {
      throw checked.reason;
    }
    assert.deepEqual(exit, { status: "fulfilled", value: [0, null] });
  } finally {
    reader.close();
  }
  console.log(
    `Verified ${version} discovery, tools and EOF via ${[command, ...args].join(" ")}`
  );
};
