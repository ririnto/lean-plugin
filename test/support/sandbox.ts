import { spawnSync } from "node:child_process";

const sandboxProbeArgs = [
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

export const probeSandbox = (timeout = 5000) =>
  spawnSync("/usr/bin/bwrap", sandboxProbeArgs, {
    encoding: "utf-8",
    killSignal: "SIGKILL",
    timeout
  });

export const sandboxSkip = (timeout?: number) => {
  if (process.platform !== "linux") {
    return "Bubblewrap requires Linux.";
  }
  const probe = probeSandbox(timeout);
  return probe.status === 0
    ? false
    : `Bubblewrap cannot start: ${probe.error?.message ?? (probe.stderr.trim() || `status ${probe.status}, signal ${probe.signal}`)}`;
};
