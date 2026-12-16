import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { test } from "node:test";

import { checkPayloadSize } from "../.github/scripts/npm-payload.ts";

await test("npm payloads need space for Base64, package metadata, and provenance", () => {
  const maximum = Math.floor(constants.MAX_STRING_LENGTH / 4) * 3;
  checkPayloadSize(100_000, 1024);
  assert.throws(() => {
    checkPayloadSize(maximum, 0);
  });
  assert.throws(() => {
    checkPayloadSize(maximum + 1, 0);
  });
  assert.throws(() => {
    checkPayloadSize(100_000, constants.MAX_STRING_LENGTH);
  });
});

await test("the registry limits the encoded request to 300 MiB", () => {
  const maximum = ((300 - 1) * 1024 * 1024 * 3) / 4;
  checkPayloadSize(maximum, 0);
  assert.throws(() => {
    checkPayloadSize(maximum + 1, 0);
  });
  assert.throws(() => {
    checkPayloadSize(maximum, 1);
  });
  assert.throws(() => {
    checkPayloadSize(225 * 1024 * 1024, 0);
  });
});
