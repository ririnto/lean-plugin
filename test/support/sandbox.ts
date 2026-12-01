import { spawnSync } from "node:child_process";

export const sandboxProbeArgs = [
  "--unshare-all",
  "--die-with-parent",
  "--new-session",
  "--ro-bind",
  "/usr",
  "/usr",
  "--ro-bind",
  "/lib",
  "/lib",
  "--ro-bind-try",
  "/lib64",
  "/lib64",
  "--",
  "/usr/bin/true"
];

export const probeSandbox = () =>
  spawnSync("/usr/bin/bwrap", sandboxProbeArgs, {
    encoding: "utf-8",
    timeout: 5000
  });
