#!/usr/bin/env node
const disconnect = () => {
  process.stdin.push(null);
};

const [command, ...args] = process.argv.slice(2);
if (command !== "mcp") {
  if (command === "--help" || command === "-h") {
    console.log("lean mcp  Start the MCP server over stdio");
  }
  const { runCli } = await import("@lean-plugin/cli/command");
  await runCli("lean");
} else if (args.length > 0) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log("Usage: lean mcp\nStart the MCP server over stdio.");
  } else {
    console.error("Usage: lean mcp");
    process.exitCode = 2;
  }
} else if (!Object.hasOwn(process, "connected") || process.connected) {
  process.once("disconnect", disconnect);
  try {
    await import("@lean-plugin/mcp/stdio");
  } finally {
    process.off("disconnect", disconnect);
  }
}
