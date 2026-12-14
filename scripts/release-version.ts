import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { leanBaseVersion } from "../src/lean-version.ts";

const parseRelease = (tag: string) => {
  const match =
    /^(?<year>[1-9]\d{3})\.(?<month>[1-9]\d?)\.(?<day>[1-9]\d?)-(?<sequence>[1-9]\d*)$/u.exec(
      tag
    );
  if (!match?.groups) {
    throw new Error("Expected a UTC release tag in YYYY.M.D-seq format");
  }
  const year = Number(match.groups.year);
  const month = Number(match.groups.month);
  const day = Number(match.groups.day);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error("Expected a real UTC calendar date in the release tag");
  }
  return { day: date.getTime(), sequence: BigInt(match.groups.sequence) };
};

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "check-order": { type: "boolean", default: false },
    json: { type: "boolean", default: false }
  }
});
const tag = positionals[0] ?? "";
const current = parseRelease(tag);
if (values["check-order"]) {
  for (const prior of readFileSync(0, "utf-8").split("\n")) {
    if (prior === "") {
      continue;
    }
    const previous = parseRelease(prior);
    if (
      current.day < previous.day ||
      (current.day === previous.day && current.sequence <= previous.sequence)
    ) {
      throw new Error(`Release tag ${tag} must be newer than ${prior}`);
    }
  }
}

const version = `${leanBaseVersion}-${tag.replace("-", ".")}`;
console.log(
  values.json
    ? JSON.stringify({ version, toolsTag: `lean-${leanBaseVersion}` })
    : version
);
