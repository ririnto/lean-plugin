import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const prepareStaging = async (
  prefix: string,
  cleanup: AsyncDisposableStack
) => {
  const root = await mkdtemp(prefix);
  cleanup.defer(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const project = path.join(root, "project");
  const staging = path.join(root, "staging");
  const preload = path.join(root, "staging.mjs");
  await Promise.all([
    mkdir(project),
    mkdir(staging),
    writeFile(
      preload,
      `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
const { mkdtemp } = fs;
fs.mkdtemp = async (prefix, options) =>
  await mkdtemp(
    prefix === "/tmp/lean-plugin-"
      ? fileURLToPath(new URL("./staging/lean-plugin-", import.meta.url))
      : prefix,
    options
  );
syncBuiltinESMExports();
`
    )
  ]);
  return { root, project, staging, preload };
};
