import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

import { checkTool } from "./support/mcp.ts";
import { sandboxSkip } from "./support/sandbox.ts";
import { prepareInstalledProject, writeToolchain } from "./support/staging.ts";

const testTimeout = 90_000;

await test(
  "the installed Lean command enforces network, environment, and toolchain boundaries",
  { skip: sandboxSkip(), timeout: testTimeout },
  async () => {
    const testDeadline = performance.now() + testTimeout;
    await using cleanup = new AsyncDisposableStack();
    const fixture = await prepareInstalledProject(
      cleanup,
      "/tmp/lean-sandbox-boundaries-",
      { "Input.lean": "def sandboxControl := 1\n" }
    );
    const { root, project } = fixture;
    const sockets = new Set<Socket>();
    const listenerErrors: Error[] = [];
    const onListenerError = (error: Error) => {
      listenerErrors.push(error);
    };
    const listener = createServer((socket) => {
      sockets.add(socket);
      socket.on("error", onListenerError);
      socket.once("close", () => {
        socket.off("error", onListenerError);
        sockets.delete(socket);
      });
      socket.end("host loopback control\n");
    });
    listener.on("error", onListenerError);
    cleanup.defer(async () => {
      try {
        for (const socket of sockets) {
          socket.destroy();
        }
        if (listener.listening) {
          await listener[Symbol.asyncDispose]();
        }
        assert.deepEqual(listenerErrors, []);
      } finally {
        listener.removeAllListeners();
      }
    });
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    assert.ok(address !== null && typeof address === "object");
    const control = createConnection({
      host: "127.0.0.1",
      port: address.port,
      signal: AbortSignal.timeout(5000)
    });
    try {
      assert.equal(await text(control), "host loopback control\n");
    } finally {
      control.destroy();
    }
    const toolchain = await writeToolchain(
      path.join(root, "toolchain"),
      `#!/bin/sh
set -eu
test "$1" = lean
test "$2" = /project/Input.lean
if detail=$(timeout 3 bash -c 'printf "probe\\n" > /dev/tcp/127.0.0.1/${address.port}' 2>&1); then
  printf 'network: reachable\\n'
else
  printf 'network: blocked\\n%s\\n' "$detail"
fi
if [ "\${LEAN_SANDBOX_BOUNDARY_DUMMY+x}" = x ]; then
  printf 'environment: inherited\\n'
else
  printf 'environment: dummy variable is absent\\n'
fi
if detail=$( ( printf 'marker\\n' > /toolchain/boundary-marker ) 2>&1); then
  printf 'toolchain: writable\\n'
else
  printf 'toolchain: blocked\\n%s\\n' "$detail"
fi
printf 'project read: %s\\n' "$(cat "$2")"
printf 'staged write succeeded\\n' > /project/staged-marker
printf 'project write: %s\\n' "$(cat /project/staged-marker)"
`
    );
    const { client } = await fixture.start(
      cleanup,
      toolchain,
      { name: "lean-sandbox-boundary-test", deadline: testDeadline },
      {
        cwd: root,
        env: { LEAN_SANDBOX_BOUNDARY_DUMMY: "synthetic-sandbox-test-value" }
      }
    );
    const { status, output } = await checkTool(client, "Input.lean", 15_000);
    assert.equal(status, "passed");
    const expected = [
      /^network: blocked$/mu,
      /Connection refused|Network is unreachable/u,
      /^environment: dummy variable is absent$/mu,
      /^toolchain: blocked$/mu,
      /Read-only file system/u,
      /^project read: def sandboxControl := 1$/mu,
      /^project write: staged write succeeded$/mu
    ];
    for (const line of expected) {
      assert.match(output, line);
    }
    await fixture.assertSources();
    assert.ok(!existsSync(path.join(project, "staged-marker")));
    assert.ok(!existsSync(path.join(toolchain, "boundary-marker")));
  }
);
