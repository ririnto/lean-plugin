import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import type { Browser, FrameLocator } from "playwright-core";
import { chromium } from "playwright-core";
import { z } from "zod";

const browserPath =
  [
    process.env.CHROME_BIN,
    ...(process.env.PATH ?? "")
      .split(path.delimiter)
      .flatMap((directory) =>
        ["google-chrome", "chromium", "chromium-browser"].map((name) =>
          path.join(directory, name)
        )
      ),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    chromium.executablePath()
  ].find((candidate) => candidate !== undefined && existsSync(candidate)) ??
  null;

const toolError = "Install the <em>Lean toolchain</em> before retrying.";

const reportColors = async ({ frame }: { frame: FrameLocator }) =>
  z.tuple([z.string(), z.string(), z.string()]).parse(
    await frame.locator("html").evaluate(`[
      getComputedStyle(document.documentElement).backgroundColor,
      getComputedStyle(document.querySelector("main")).color,
      getComputedStyle(document.querySelector("#verify")).backgroundColor
    ]`)
  );

const observeExit = (child: ChildProcess) => {
  let exited = false;
  const onExit = () => {
    exited = true;
  };
  child.once("exit", onExit);
  return () => {
    child.off("exit", onExit);
    assert.ok(
      child.pid === undefined || exited,
      `No exit event was observed for child ${child.pid}.`
    );
  };
};

const run = async (file: string, args: string[], cwd?: string) => {
  const timeout = 15_000;
  const child = spawn(file, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL"
  });
  const timer = new AbortController();
  const deadline = delay(timeout + 5000, null, { signal: timer.signal });
  const output = Promise.allSettled([
    text(child.stdout),
    text(child.stderr),
    once(child, "close", { signal: timer.signal })
  ]);
  try {
    const [exit] = (await Promise.race([
      Promise.allSettled([once(child, "exit", { signal: timer.signal })]),
      deadline
    ])) ?? [null];
    if (exit === null) {
      throw new Error(`Timed out waiting for ${file} to exit after SIGKILL.`);
    }
    if (exit.status === "rejected") {
      throw exit.reason instanceof Error
        ? exit.reason
        : new Error(`Could not run ${file}.`, { cause: exit.reason });
    }
    const drained = await Promise.race([output, deadline]);
    if (drained === null) {
      throw new Error(
        `Timed out draining stdout and stderr and waiting for close from ${file}.`
      );
    }
    const [stdout, stderr, closed] = drained;
    if (closed.status === "rejected") {
      throw closed.reason instanceof Error
        ? closed.reason
        : new Error(`Could not close ${file}.`, { cause: closed.reason });
    }
    if (stdout.status !== "fulfilled" || stderr.status !== "fulfilled") {
      throw new Error(`Could not read output from ${file}.`);
    }
    if (child.exitCode !== 0) {
      throw new Error(
        stderr.value.trim() ||
          `${file} exited with ${String(child.exitCode ?? child.signalCode)}.`
      );
    }
    return stdout.value;
  } finally {
    timer.abort();
    child.stdout.destroy();
    child.stderr.destroy();
  }
};

await test(
  "the packaged verification report follows the MCP Apps host lifecycle",
  { timeout: 60_000 },
  async (context) => {
    let skip: string | false = "The report cases require Linux.";
    if (process.platform === "linux") {
      try {
        await run("/usr/bin/bwrap", [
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
        ]);
        skip =
          browserPath === null
            ? "No installed Chrome or Chromium found. Set CHROME_BIN to its executable."
            : false;
      } catch (error) {
        if (error instanceof assert.AssertionError) {
          throw error;
        }
        skip = `Bubblewrap cannot start: ${
          error instanceof Error
            ? (error.message.trim().split("\n").at(-1) ?? error.message)
            : String(error)
        }`;
      }
    }
    await using cleanup = new AsyncDisposableStack();
    let fixture: { browser: Browser; report: string } | null = null;
    if (skip === false) {
      assert.ok(browserPath !== null);
      const packageDirectory = await mkdtemp(
        path.join(tmpdir(), "lean-report-")
      );
      cleanup.defer(async () => {
        await rm(packageDirectory, { recursive: true, force: true });
      });
      const repo = fileURLToPath(new URL("..", import.meta.url));
      const copyErrors: unknown[] = [];
      for (const result of await Promise.allSettled([
        ...[
          "assets",
          "package.json",
          "pnpm-workspace.yaml",
          "src",
          "tsconfig.json"
        ].map(async (entry) => {
          await cp(path.join(repo, entry), path.join(packageDirectory, entry), {
            recursive: true
          });
        }),
        symlink(
          path.join(repo, "node_modules"),
          path.join(packageDirectory, "node_modules"),
          "junction"
        )
      ])) {
        if (result.status === "rejected") {
          copyErrors.push(result.reason);
        }
      }
      if (copyErrors.length > 0) {
        throw new AggregateError(
          copyErrors,
          "Could not prepare the report package fixture."
        );
      }
      const tarball = path.join(packageDirectory, "lean-plugin.tgz");
      await run("pnpm", ["pack", "--out", tarball], packageDirectory);
      fixture = {
        report: await run("tar", [
          "-xOf",
          tarball,
          "package/assets/verification.html"
        ]),
        browser: await (async () => {
          const server = await chromium.launchServer({
            executablePath: browserPath,
            timeout: 15_000
          });
          const confirmExit = observeExit(server.process());
          cleanup.defer(async () => {
            try {
              await server.close();
            } finally {
              confirmExit();
            }
          });
          const browser = await chromium.connect(server.wsEndpoint(), {
            timeout: 5000
          });
          cleanup.defer(async () => {
            await browser.close();
          });
          return browser;
        })()
      };
    }
    const openReport = async (
      subtest: TestContext,
      {
        colorScheme = "light",
        hostTheme = null,
        serverTools = true
      }: {
        colorScheme?: "light" | "dark";
        hostTheme?: "light" | "dark" | null;
        serverTools?: boolean;
      } = {}
    ) => {
      assert.ok(fixture !== null);
      const page = await fixture.browser.newPage({ colorScheme });
      subtest.after(async () => {
        await page.close();
      });
      await page.clock.install();
      await page.route("http://host.test/**", async (route) => {
        await route.fulfill({
          body: route.request().url().endsWith("/report")
            ? fixture.report
            : `<!doctype html>
  <meta charset="utf-8">
  <meta name="color-scheme" content="light dark">
  <iframe title="Lean verification" src="/report" sandbox="allow-scripts"
    width="680" height="235" style="display:block;border:0"></iframe>
  <button id="result">Return result</button>
  <button id="structured-result">Return structured result</button>
  <button id="tool-error">Return tool error</button>
  <button id="error">Return error</button>
  <button id="teardown">Tear down resource</button>
  <button id="ping">Ping</button>
  <button id="theme-light">Set light theme</button>
  <button id="theme-unsupported">Set unsupported theme</button>
  <button id="context-other">Update other context</button>
  <output id="trace" data-calls="0" data-initializations="0" hidden></output>
  <script>
    const frame = document.querySelector("iframe");
    const trace = document.getElementById("trace").dataset;
    let call = null;
    const send = (message) =>
      frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
    const updateContext = (id, params) => {
      send({ method: "ui/notifications/host-context-changed", params });
      send({ id, method: "ping" });
    };
    window.addEventListener("message", ({ data, source }) => {
      if (source !== frame.contentWindow || data.jsonrpc !== "2.0") return;
      if (data.method === "ui/initialize") {
        trace.initializations = String(Number(trace.initializations) + 1);
        send({ id: data.id, result: {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "Report test host", version: "1.0.0" },
          hostCapabilities: ${JSON.stringify(serverTools ? { serverTools: {} } : {})}${
            hostTheme === null
              ? ""
              : `, hostContext: { theme: ${JSON.stringify(hostTheme)} }`
          }
        } });
      } else if (data.method === "ui/notifications/initialized") {
        trace.ready = "true";
      } else if (data.method === "tools/call") {
        trace.calls = String(Number(trace.calls) + 1);
        trace.params = JSON.stringify(data.params);
        call = data.id;
      } else if (data.method === "notifications/cancelled") {
        trace.cancelled = "true";
      } else if (["teardown", "ping", "themeLight", "themeUnsupported", "contextOther"].includes(data.id)) {
        trace[data.id] = JSON.stringify(data.result);
      }
    });
    document.getElementById("result").onclick = () => send({
      id: call,
      result: { content: [{ type: "text", text: JSON.stringify({
        status: "passed", output: "Lake check passed."
      }) }] }
    });
    document.getElementById("structured-result").onclick = () => send({
      id: call,
      result: {
        isError: true,
        content: [],
        structuredContent: {
          status: "unavailable", output: "The Lean toolchain is unavailable."
        }
      }
    });
    document.getElementById("tool-error").onclick = () => send({
      id: call,
      result: {
        isError: true,
        content: [{ type: "text", text: ${JSON.stringify(toolError)} }]
      }
    });
    document.getElementById("error").onclick = () => send({
      id: call, error: { code: -32_000, message: "Host refused the tool call." }
    });
    document.getElementById("teardown").onclick = () => send({
      id: "teardown", method: "ui/resource-teardown", params: {}
    });
    document.getElementById("ping").onclick = () => send({ id: "ping", method: "ping" });
    document.getElementById("theme-light").onclick = () => updateContext("themeLight", { theme: "light" });
    document.getElementById("theme-unsupported").onclick = () => updateContext("themeUnsupported", { theme: "sepia" });
    document.getElementById("context-other").onclick = () => updateContext("contextOther", { displayMode: "inline" });
  </script>`,
          contentType: "text/html"
        });
      });
      await page.goto("http://host.test/");
      const frame = page.frameLocator("iframe");
      const verify = frame.getByRole("button", { name: "Verify" });
      const status = frame.getByRole("status");
      const waitForStatus = async (hasText: string) => {
        await status.filter({ hasText }).waitFor();
      };
      const trace = page.locator("#trace");
      await page.locator('#trace[data-ready="true"]').waitFor({
        state: "attached"
      });
      if (serverTools) {
        await waitForStatus("Ready. Select Verify to run the package check.");
        await verify.click();
        await waitForStatus("Verification is running…");
        await page.locator('#trace[data-calls="1"]').waitFor({
          state: "attached"
        });
        assert.deepEqual(
          JSON.parse((await trace.getAttribute("data-params")) ?? "null"),
          {
            arguments: {},
            name: "lean_verify"
          }
        );
      }
      return { page, frame, status, trace, verify, waitForStatus };
    };
    await context.test(
      "a host without serverTools keeps verification unavailable",
      { skip },
      async (subtest) => {
        const { page, frame, trace, verify, waitForStatus } = await openReport(
          subtest,
          { serverTools: false }
        );
        const disabled = await verify.isDisabled();
        await verify.dispatchEvent("click");
        await page.locator("#ping").click();
        await page
          .locator('#trace[data-ping="{}"]')
          .waitFor({ state: "attached" });
        assert.equal(await trace.getAttribute("data-calls"), "0");
        assert.ok(disabled);
        await waitForStatus("Lean verification is unavailable.");
        const reason = frame.locator("pre");
        assert.ok(await reason.isVisible());
        assert.equal(
          await reason.textContent(),
          "This host does not support app-initiated server tool calls."
        );

        await openReport(subtest);
      }
    );
    await context.test(
      "a dark host overrides a light browser and can change the open report",
      { skip },
      async (subtest) => {
        const light = await reportColors(await openReport(subtest));
        const dark = await reportColors(
          await openReport(subtest, { colorScheme: "dark" })
        );
        const report = await openReport(subtest, { hostTheme: "dark" });
        assert.deepEqual(await reportColors(report), dark);
        assert.ok(dark.every((color, index) => color !== light[index]));
        await report.page.locator("#context-other").click();
        await report.page
          .locator("[data-context-other]")
          .waitFor({ state: "attached" });
        assert.deepEqual(await reportColors(report), dark);
        await report.page.locator("#theme-light").click();
        await report.page
          .locator("[data-theme-light]")
          .waitFor({ state: "attached" });
        assert.deepEqual(await reportColors(report), light);
        assert.equal(
          await report.trace.getAttribute("data-initializations"),
          "1"
        );
        assert.equal(await report.trace.getAttribute("data-calls"), "1");
        await report.page.locator("#result").click();
        await report.waitForStatus("Verification passed.");
      }
    );
    await context.test(
      "a light host overrides a dark browser and an unsupported theme restores the browser",
      { skip },
      async (subtest) => {
        const report = await openReport(subtest, {
          colorScheme: "dark",
          hostTheme: "light"
        });
        assert.deepEqual(
          await reportColors(report),
          await reportColors(await openReport(subtest))
        );
        await report.page.locator("#theme-unsupported").click();
        await report.page
          .locator("[data-theme-unsupported]")
          .waitFor({ state: "attached" });
        assert.deepEqual(
          await reportColors(report),
          await reportColors(await openReport(subtest, { colorScheme: "dark" }))
        );
        assert.equal(
          await report.trace.getAttribute("data-initializations"),
          "1"
        );
      }
    );
    const checkLongVerification = async (
      subtest: TestContext,
      color: "light" | "dark"
    ) => {
      const { page, frame, trace, verify, waitForStatus } = await openReport(
        subtest,
        { colorScheme: color }
      );
      await page.clock.fastForward(31_000);
      await waitForStatus("Verification is still running after 30 seconds.");
      await page.clock.fastForward(660_000);
      assert.ok(await verify.isDisabled());
      await verify.dispatchEvent("click");
      await verify.dispatchEvent("click");
      await page.locator("#ping").click();
      await page
        .locator('#trace[data-ping="{}"]')
        .waitFor({ state: "attached" });
      assert.equal(await trace.getAttribute("data-calls"), "1");
      const screenshots = process.env.LEAN_PLUGIN_REPORT_SCREENSHOTS;
      if (screenshots !== undefined) {
        await page.locator("iframe").screenshot({
          path: path.join(screenshots, `verification-notice-${color}.png`)
        });
      }
      await page.locator("#result").click();
      await waitForStatus("Verification passed.");
      assert.equal(
        await frame.locator("pre").textContent(),
        "Lake check passed."
      );
      assert.ok(await verify.isEnabled());
    };
    await context.test(
      "a long verification stays pending in light mode",
      { skip },
      async (subtest) => {
        await checkLongVerification(subtest, "light");
      }
    );
    await context.test(
      "a long verification stays pending in dark mode",
      { skip },
      async (subtest) => {
        await checkLongVerification(subtest, "dark");
      }
    );
    await context.test(
      "stopping a wait ignores its old result and requires reopening",
      { skip },
      async (subtest) => {
        const { page, frame, status, trace, verify, waitForStatus } =
          await openReport(subtest);
        const stop = frame.getByRole("button", {
          name: "Stop waiting",
          includeHidden: true
        });
        const abandoned =
          "Stopped waiting. The check might still be running. Reopen this report to verify again.";
        await stop.press("Enter");
        await waitForStatus(abandoned);
        assert.ok(await stop.isHidden());
        assert.equal(await status.and(frame.locator(":focus")).count(), 1);
        await page.clock.fastForward(31_000);
        await page.locator("#result").click();
        await verify.dispatchEvent("click");
        await page.locator("#ping").click();
        await page
          .locator('#trace[data-ping="{}"]')
          .waitFor({ state: "attached" });
        assert.equal(await status.textContent(), abandoned);
        assert.ok(await frame.locator("pre").isHidden());
        assert.ok(await verify.isDisabled());
        assert.equal(await trace.getAttribute("data-cancelled"), null);
        assert.equal(await trace.getAttribute("data-calls"), "1");
        await page.reload();
        await waitForStatus("Ready. Select Verify to run the package check.");
        assert.ok(await stop.isHidden());
        await verify.click();
        await page
          .locator('#trace[data-calls="1"]')
          .waitFor({ state: "attached" });
        await page.locator("#result").click();
        await waitForStatus("Verification passed.");
      }
    );
    await context.test(
      "a short response completes without a later notice",
      { skip },
      async (subtest) => {
        const { page, status, verify, waitForStatus } =
          await openReport(subtest);
        await page.locator("#result").click();
        await waitForStatus("Verification passed.");
        await page.clock.fastForward(31_000);
        assert.equal(await status.textContent(), "Verification passed.");
        assert.ok(await verify.isEnabled());
      }
    );
    await context.test(
      "a structured verification result keeps its status and output",
      { skip },
      async (subtest) => {
        const { page, frame, verify, waitForStatus } =
          await openReport(subtest);
        await page.locator("#structured-result").click();
        await waitForStatus("Verification unavailable.");
        assert.equal(
          await frame.locator("pre").textContent(),
          "The Lean toolchain is unavailable."
        );
        assert.ok(await verify.isEnabled());
      }
    );
    await context.test(
      "a tool execution error appears as literal text",
      { skip },
      async (subtest) => {
        const { page, frame, status, verify, waitForStatus } =
          await openReport(subtest);
        assert.ok(await verify.isDisabled());
        await page.locator("#tool-error").click();
        await waitForStatus("The verification tool returned an error.");
        assert.ok(await frame.locator("pre").isVisible());
        assert.equal(await frame.locator("pre").textContent(), toolError);
        assert.equal(await frame.locator("pre em").count(), 0);
        await page.clock.fastForward(31_000);
        assert.equal(
          await status.textContent(),
          "The verification tool returned an error."
        );
        assert.ok(await verify.isEnabled());
      }
    );
    await context.test(
      "a host error appears after the long-wait notice",
      { skip },
      async (subtest) => {
        const { page, frame, verify, waitForStatus } =
          await openReport(subtest);
        await page.clock.fastForward(31_000);
        await waitForStatus("Verification is still running after 30 seconds.");
        await page.locator("#error").click();
        await waitForStatus("The verification request could not be completed.");
        assert.equal(
          await frame.locator("pre").textContent(),
          "Host refused the tool call."
        );
        assert.ok(await verify.isEnabled());
      }
    );
    await context.test(
      "teardown closes a pending verification",
      { skip },
      async (subtest) => {
        const { page, status, trace, verify, waitForStatus } =
          await openReport(subtest);
        await page.locator("#teardown").click();
        await waitForStatus("Connection to the MCP Apps host closed.");
        await page
          .locator('#trace[data-teardown="{}"]')
          .waitFor({ state: "attached" });
        await page.clock.fastForward(660_000);
        await page.locator("#result").click();
        await verify.dispatchEvent("click");
        assert.equal(
          await status.textContent(),
          "Connection to the MCP Apps host closed."
        );
        assert.ok(await verify.isDisabled());
        assert.equal(await trace.getAttribute("data-calls"), "1");
      }
    );
    await context.test(
      "pagehide closes a pending connection",
      { skip },
      async (subtest) => {
        const { page, frame, status, trace, verify, waitForStatus } =
          await openReport(subtest);
        await frame
          .locator("body")
          .evaluate("window.dispatchEvent(new Event('pagehide'))");
        await waitForStatus("Connection to the MCP Apps host closed.");
        await page.clock.fastForward(660_000);
        await page.locator("#result").click();
        await verify.dispatchEvent("click");
        assert.equal(
          await status.textContent(),
          "Connection to the MCP Apps host closed."
        );
        assert.ok(await verify.isDisabled());
        assert.equal(await trace.getAttribute("data-calls"), "1");
      }
    );
  }
);
