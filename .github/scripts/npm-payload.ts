import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { record } from "./release-state.ts";

const provenanceReserve = 1024 * 1024;

export const checkPayloadSize = (bytes: number, metadata: number) => {
  assert.ok(
    4 * Math.ceil(bytes / 3) + metadata + provenanceReserve <=
      constants.MAX_STRING_LENGTH,
    `The npm publish request for ${bytes} bytes would exceed the Node.js string budget.`
  );
};

const preflight = (archive: string) => {
  const { size } = statSync(archive);
  checkPayloadSize(size, 0);
  const packed: unknown = JSON.parse(
    execFileSync(
      "npm",
      [
        "pack",
        "--dry-run",
        "--offline",
        "--ignore-scripts",
        "--json",
        path.resolve(archive)
      ],
      {
        encoding: "utf-8",
        maxBuffer: 32 * 1024 * 1024
      }
    )
  );
  assert.ok(Array.isArray(packed) && packed.length === 1);
  const manifest = record(
    JSON.parse(
      execFileSync("tar", ["-xOzf", archive, "package/package.json"], {
        encoding: "utf-8"
      })
    )
  );
  const { name, version } = manifest;
  assert.ok(typeof name === "string" && typeof version === "string");
  const bytes = readFileSync(archive);
  const integrity = `sha512-${hash("sha512", bytes, "base64")}`;
  assert.partialDeepStrictEqual(record(packed[0]), {
    name,
    version,
    size,
    integrity
  });
  const attachment = {
    content_type: "application/octet-stream",
    data: "",
    length: size
  };
  const body = {
    _id: name,
    name,
    access: "public",
    "dist-tags": { latest: version },
    versions: {
      [version]: {
        ...manifest,
        dist: { integrity, shasum: hash("sha1", bytes) }
      }
    },
    _attachments: { [`${name}-${version}.tgz`]: attachment }
  };
  checkPayloadSize(size, JSON.stringify(body).length);
  attachment.data = bytes.toString("base64");
  const { length } = JSON.stringify(body);
  assert.ok(length + provenanceReserve <= constants.MAX_STRING_LENGTH);
  console.log(JSON.stringify({ name, version, size, integrity, length }));
};

if (import.meta.main) {
  assert.ok(process.argv.length > 2);
  for (const archive of process.argv.slice(2)) {
    preflight(archive);
  }
}
