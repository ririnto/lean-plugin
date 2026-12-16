import { realpath } from "node:fs/promises";

export const bubblewrap = "/usr/bin/bwrap";
const roots = [
  "/bin",
  "/lib",
  "/lib64",
  "/usr/bin",
  "/usr/lib",
  "/usr/lib64"
] as const;

const whichAlternative = "/etc/alternatives/which";
const whichDebianutils = "/usr/bin/which.debianutils";

export const namespaceArgs = async (toolchain: string) => {
  const mounts = await Promise.all(
    roots.map(async (root) => {
      const source = await realpath(root).catch(() => null);
      return source === null ? [] : ["--ro-bind", source, root];
    })
  );
  const whichTarget = await realpath(whichAlternative).catch(() => null);
  return [
    "--unshare-all",
    "--die-with-parent",
    "--clearenv",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/home/lean",
    "--dir",
    "/root",
    "--dir",
    "/run/user",
    "--dir",
    "/var",
    "--setenv",
    "HOME",
    "/home/lean",
    "--setenv",
    "PATH",
    "/toolchain/bin:/usr/bin:/bin",
    "--setenv",
    "LAKE_NO_CACHE",
    "1",
    "--setenv",
    "COMPARATOR_BWRAP",
    bubblewrap,
    ...mounts.flat(),
    ...(whichTarget === whichDebianutils
      ? ["--symlink", whichDebianutils, whichAlternative]
      : []),
    "--ro-bind",
    toolchain,
    "/toolchain"
  ];
};

export const profile = `(version 1)
(deny default)
(import "system.sb")
(deny network*)
(deny appleevent-send)
(deny mach-lookup)
(deny mach-register)
;; /bin/sh reads the system shell selection on macOS 15.
(allow file-read* (literal "/private/var/select/sh"))
(allow file-read-metadata (path-ancestors (param "WORK")) (path-ancestors (param "TOOLCHAIN")))
(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/bin") (subpath "/bin") (subpath (param "TOOLCHAIN")) (subpath (param "WORK")))
;; The pinned Lean uses libuv, which needs posix_spawn on macOS.
(deny syscall-unix (syscall-number SYS_setpgid SYS_setsid))
(allow process-fork)
(allow process-exec (subpath (param "TOOLCHAIN")) (subpath "/bin") (subpath "/usr/bin") (subpath (param "WORK")))
(unless (equal? (param "WRITE") "/dev/null")
  (allow file-write* (subpath (param "WRITE"))))`;
