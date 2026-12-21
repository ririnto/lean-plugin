#!/usr/bin/env node
import { runCheck } from "@lean-plugin/cli/command";

await runCheck("diagnostics");
