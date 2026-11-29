import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright-core";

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

const hostPage = `<!doctype html>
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
  <output id="trace" data-calls="0" hidden></output>
  <script>
    const frame = document.querySelector("iframe");
    const trace = document.getElementById("trace").dataset;
    let call = null;
    const send = (message) =>
      frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
    window.addEventListener("message", ({ data, source }) => {
      if (source !== frame.contentWindow || data.jsonrpc !== "2.0") return;
      if (data.method === "ui/initialize") {
        send({ id: data.id, result: {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "Report test host", version: "1.0.0" },
          hostCapabilities: { serverTools: {} }
        } });
      } else if (data.method === "ui/notifications/initialized") {
        trace.ready = "true";
      } else if (data.method === "tools/call") {
        trace.calls = String(Number(trace.calls) + 1);
        trace.params = JSON.stringify(data.params);
        call = data.id;
      } else if (data.id === "teardown" || data.id === "ping") {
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
  </script>`;

await test(
  "the packaged verification report follows the MCP Apps host lifecycle",
  {
    skip:
      browserPath === null &&
      !(
        process.platform === "linux" && process.env.GITHUB_ACTIONS === "true"
      ) &&
      "No installed Chrome or Chromium found. Set CHROME_BIN to its executable.",
    timeout: 60_000
  },
  async (context) => {
    assert.ok(
      browserPath !== null,
      "The hosted Linux check requires installed Chrome."
    );
    const packageDirectory = await mkdtemp(path.join(tmpdir(), "lean-report-"));
    context.after(async () => {
      await rm(packageDirectory, { recursive: true, force: true });
    });
    const repo = fileURLToPath(new URL("..", import.meta.url));
    await Promise.all([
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
    ]);
    const tarball = path.join(packageDirectory, "lean-plugin.tgz");
    execFileSync("pnpm", ["pack", "--out", tarball], { cwd: packageDirectory });
    const report = execFileSync(
      "tar",
      ["-xOf", tarball, "package/assets/verification.html"],
      { encoding: "utf-8" }
    );
    const browser = await chromium.launch({ executablePath: browserPath });
    context.after(async () => {
      await browser.close();
    });
    const openReport = async (colorScheme: "light" | "dark" = "light") => {
      const page = await browser.newPage({ colorScheme });
      await page.clock.install();
      await page.route("http://host.test/**", async (route) => {
        await route.fulfill({
          body: route.request().url().endsWith("/report") ? report : hostPage,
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
      await waitForStatus("Ready. Select Verify to run the package check.");
      await page.locator('#trace[data-ready="true"]').waitFor({
        state: "attached"
      });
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
      return { page, frame, status, trace, verify, waitForStatus };
    };
    const checkLongVerification = async (color: "light" | "dark") => {
      const { page, frame, trace, verify, waitForStatus } =
        await openReport(color);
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
      async () => {
        await checkLongVerification("light");
      }
    );
    await context.test(
      "a long verification stays pending in dark mode",
      async () => {
        await checkLongVerification("dark");
      }
    );
    await context.test(
      "a short response completes without a later notice",
      async () => {
        const { page, status, verify, waitForStatus } = await openReport();
        await page.locator("#result").click();
        await waitForStatus("Verification passed.");
        await page.clock.fastForward(31_000);
        assert.equal(await status.textContent(), "Verification passed.");
        assert.ok(await verify.isEnabled());
      }
    );
    await context.test(
      "a structured verification result keeps its status and output",
      async () => {
        const { page, frame, verify, waitForStatus } = await openReport();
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
      async () => {
        const { page, frame, status, verify, waitForStatus } =
          await openReport();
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
      async () => {
        const { page, frame, verify, waitForStatus } = await openReport();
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
    await context.test("teardown closes a pending verification", async () => {
      const { page, status, trace, verify, waitForStatus } = await openReport();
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
    });
    await context.test("pagehide closes a pending connection", async () => {
      const { page, frame, status, trace, verify, waitForStatus } =
        await openReport();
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
    });
  }
);
