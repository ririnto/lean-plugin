import assert from "node:assert/strict";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import root from "../package.json" with { type: "json" };
import { runtimeMetadata } from "../packages/runtime/src/runtime-metadata.ts";

export const stageWorkspace = async (directory: string) => {
  const product = path.join(directory, "apps/lean-plugin");
  const {
    workspaces,
    packageManager: _packageManager,
    scripts: _scripts,
    devDependencies: _devDependencies,
    ...manifest
  } = root;
  await mkdir(product, { recursive: true });
  await Promise.all([
    writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ private: true, workspaces })
    ),
    writeFile(path.join(product, "package.json"), JSON.stringify(manifest)),
    ...["apps", "packages"].map(async (group) => {
      const entries = await readdir(group, { withFileTypes: true });
      await Promise.all(
        entries
          .filter(
            (entry) =>
              entry.isDirectory() &&
              (group === "apps" ||
                entry.name === "runtime" ||
                entry.name.startsWith("runtime."))
          )
          .map(async ({ name }) => {
            const project = path.join(group, name);
            const file = path.join(project, "package.json");
            await mkdir(path.join(directory, project), { recursive: true });
            if (group === "packages") {
              const metadata: unknown = JSON.parse(
                await readFile(file, "utf-8")
              );
              assert.partialDeepStrictEqual(metadata, {
                name: `@lean-plugin/${name}`,
                version: runtimeMetadata.version
              });
            }
            await cp(file, path.join(directory, file));
          })
      );
    })
  ]);
  return product;
};
