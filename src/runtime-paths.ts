import path from "node:path";

export const nestedPath = (root: string, descendant: string) => {
  const child = path.relative(root, descendant);
  return (
    child !== "" &&
    child !== ".." &&
    !child.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(child)
  );
};

export const separateFromProject = (project: string, toolchain: string) => {
  if (
    toolchain === "/" ||
    project === toolchain ||
    nestedPath(project, toolchain) ||
    nestedPath(toolchain, project)
  ) {
    throw new Error(
      "Project and toolchain must be separate, dedicated directories."
    );
  }
};
