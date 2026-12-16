import manifest from "../packages/runtime/package.json" with { type: "json" };

export const runtimeMetadata = {
  name: manifest.name,
  version: manifest.version,
  type: manifest.type,
  exports: manifest.exports,
  types: manifest.types,
  bin: manifest.bin,
  engines: manifest.engines
};
