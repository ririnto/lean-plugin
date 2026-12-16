# Lean and Lake for Node.js

Install `@lean-plugin/runtime` with Node.js 24 or later. npm and pnpm select
the native package for macOS or glibc Linux on x64 or arm64. Keep optional
dependencies enabled. The runtime installs two required data packages,
`@lean-plugin/runtime.part1` and `@lean-plugin/runtime.part2`, at its
exact version. They contain the compiled Init, Std, Lean and Lake modules.
Installation needs no scripts or extra downloads.

```sh
pnpm add -D @lean-plugin/runtime
pnpm exec lean --version
pnpm exec lake --version
pnpm exec lean --print-prefix
```

Run `pnpm exec lake build` from a trusted Lake project with its dependencies
prepared. These commands run the upstream tools in the current directory.
They can execute project code and write build outputs. For isolated checks,
use the separate `@lean-plugin/cli` or `@lean-plugin/mcp` package.

## Open a private toolchain

```js
import { execFileSync } from "node:child_process";
import { openRuntime } from "@lean-plugin/runtime";

const runtime = await openRuntime();
try {
  execFileSync(runtime.lean, ["--version"], {
    env: { ...process.env, ...runtime.env },
    stdio: "inherit"
  });
} finally {
  await runtime.close();
}
```

`sysroot`, `lean` and `lake` are absolute paths. The returned `env` sets
`LEAN_SYSROOT`, a toolchain-first `PATH` and `LAKE_NO_CACHE`. Pass an
`AbortSignal` as `signal` to stop preparation. Reuse the handle for related
commands. Wait for all children to finish before calling `close()` or using
async disposal. Closing a private handle removes its temporary directory.

## Storage

The two commands and `openRuntime({ cache: true })` reuse a private,
versioned directory under `$XDG_CACHE_HOME/lean-plugin`. Without that
variable the parent is `~/Library/Caches` on macOS and `~/.cache` on Linux.
The first use needs about 3 GiB of free space. The runtime joins both
archives and verifies the original SHA-512 digest from the native package
before extracting any files. The prefix stays available
after a command exits. Concurrent commands wait for one extraction.
If extraction stops early, the next command cleans up the interrupted
copy and starts again. If a cached file changes, the next command extracts
a fresh copy at a different path. Existing handles keep their original
directory. Later commands check both data packages without rewriting
the archive. Remove old copies only when no command uses them.

Extraction uses the bundled `leantar` with `/usr/bin/sandbox-exec` on macOS
or `/usr/bin/bwrap` on Linux. Use a host that permits the sandbox. The
package never installs system tools or falls back to an ambient Lean.
