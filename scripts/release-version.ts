import { leanBaseVersion } from "../src/lean-version.ts";

const { date, sequence } =
  /^(?<date>[1-9][0-9]{3}\.(?:[1-9]|1[0-2])\.(?:[1-9]|[12][0-9]|3[01]))-(?<sequence>[1-9][0-9]*)$/u.exec(
    process.argv[2] ?? ""
  )?.groups ?? {};
if (date === undefined || sequence === undefined) {
  throw new Error("Expected a UTC release tag in YYYY.M.D-seq format");
}
const [year, month, day] = date.split(".").map(Number);
if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) {
  throw new Error("Expected a real UTC calendar date in the release tag");
}
const version = `${leanBaseVersion}-${date}.${sequence}`;
console.log(
  process.argv[3] === "--json"
    ? JSON.stringify({ version, toolsTag: `lean-${leanBaseVersion}` })
    : version
);
