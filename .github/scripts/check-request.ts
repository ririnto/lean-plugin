import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposable, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { json } from "node:stream/consumers";
import type { CustomPromisify } from "node:util";
import { promisify } from "node:util";

import { leanBaseVersion } from "../../packages/runtime/src/lean-version.ts";
import { checkPayloadSize, requestLimit } from "./npm-payload.ts";
import { record } from "./release-state.ts";

const [archive, bundle] = process.argv.slice(2);
const manifest = record(
  JSON.parse(
    execFileSync("tar", ["-xOzf", archive, "package/package.json"], {
      encoding: "utf-8"
    })
  )
);
const { name, version } = manifest;
assert.ok(typeof name === "string" && name.startsWith("@lean-plugin/"));
assert.ok(typeof version === "string");
assert.equal(manifest.publishConfig, undefined);
assert.equal(manifest.scripts, undefined);
const tag = `lean-${leanBaseVersion}`;
const { size } = await stat(archive);
const proof = await readFile(bundle, "utf-8");
checkPayloadSize(
  size,
  Buffer.byteLength(proof) + Buffer.byteLength(JSON.stringify(manifest))
);
const digest = hash("sha512", await readFile(archive));
await using directory = await mkdtempDisposable(
  path.join(tmpdir(), "lean-request-")
);
await using receiver = createServer();
receiver.listen(0, "127.0.0.1");
await once(receiver, "listening");
const address = receiver.address();
assert.ok(address !== null && typeof address === "object");
const origin = `127.0.0.1:${address.port}`;
const userconfig = path.join(directory.path, "local");
const globalconfig = path.join(directory.path, "global");
await writeFile(userconfig, `//${origin}/:_authToken=loopback-test-only\n`);
await writeFile(globalconfig, "");
const received = Promise.withResolvers<number>();
let requests = 0;
receiver.on("request", (request, response) => {
  if (request.method === "GET") {
    response.writeHead(404).end('{"error":"Not found"}');
    return;
  }
  const handle = async () => {
    try {
      assert.equal(request.url?.toLowerCase(), `/${name.replace("/", "%2f")}`);
      assert.equal(request.method, "PUT");
      requests += 1;
      assert.equal(requests, 1);
      const bytes = Number(request.headers["content-length"]);
      assert.ok(bytes > size && bytes <= requestLimit);
      const body = record(await json(request));
      assert.equal(body.name, name);
      assert.equal(body.access, "public");
      assert.deepEqual(body["dist-tags"], { [tag]: version });
      const attachments = record(body._attachments);
      const payload = record(attachments[`${name}-${version}.tgz`]);
      assert.equal(payload.length, size);
      assert.ok(typeof payload.data === "string");
      assert.equal(hash("sha512", Buffer.from(payload.data, "base64")), digest);
      const signature = record(attachments[`${name}-${version}.sigstore`]);
      assert.ok(typeof signature.data === "string");
      assert.deepEqual(JSON.parse(signature.data), JSON.parse(proof));
      response.writeHead(201).end('{"ok":true}');
      return bytes;
    } catch (error) {
      response.writeHead(400).end('{"error":"Invalid request"}');
      throw error;
    }
  };
  received.resolve(handle());
});
const command: CustomPromisify<typeof execFile.__promisify__> = execFile;
const [bytes] = await Promise.all([
  received.promise,
  promisify(command)(
    "npm",
    [
      "publish",
      path.resolve(archive),
      "--access=public",
      `--tag=${tag}`,
      `--provenance-file=${path.resolve(bundle)}`,
      "--ignore-scripts",
      "--fetch-retries=0",
      `--registry=http://${origin}/`,
      `--userconfig=${userconfig}`,
      `--globalconfig=${globalconfig}`,
      "--logs-max=0",
      "--browser=false",
      "--no-update-notifier"
    ],
    {
      cwd: directory.path,
      timeout: 180_000,
      env: {
        HOME: directory.path,
        PATH: process.env.PATH,
        NO_PROXY: "127.0.0.1"
      }
    }
  )
]);
assert.equal(requests, 1);
console.log(
  JSON.stringify({
    name,
    version,
    sha512: digest,
    size,
    bytes,
    remaining: requestLimit - bytes
  })
);
