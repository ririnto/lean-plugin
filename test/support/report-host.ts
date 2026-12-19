import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import type { Browser } from "playwright-core";
import { chromium } from "playwright-core";

import { packFixture, runCommand } from "./install.ts";

const browserPath =
  [
    process.env.CHROME_BIN,
    chromium.executablePath(),
    ...(process.env.PATH ?? "")
      .split(path.delimiter)
      .flatMap((directory) =>
        ["google-chrome", "chromium", "chromium-browser"].map((name) =>
          path.join(directory, name)
        )
      ),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  ].find((candidate) => candidate !== undefined && existsSync(candidate)) ??
  null;

export const reportSkip =
  browserPath === null
    ? "No installed Chrome or Chromium found. Set CHROME_BIN to its executable."
    : false;

export const startReportHost = async (cleanup: AsyncDisposableStack) => {
  assert.ok(browserPath !== null);
  const { path: directory } = cleanup.use(
    await mkdtempDisposable(path.join(tmpdir(), "lean-report-"))
  );
  const { stdout: report } = await runCommand(
    "tar",
    ["-xOf", await packFixture(directory), "package/assets/verification.html"],
    { encoding: "utf-8", timeout: 15_000, killSignal: "SIGKILL" }
  );
  const server = await chromium.launchServer({
    artifactsDir: directory,
    executablePath: browserPath,
    timeout: 30_000
  });
  const child = server.process();
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  cleanup.defer(async () => {
    try {
      await server.close();
    } finally {
      assert.ok(
        child.pid === undefined || exited,
        `No exit event was observed for child ${child.pid}.`
      );
      assert.equal(
        child.signalCode,
        null,
        "The report browser was terminated by a signal."
      );
    }
  });
  const browser = await chromium.connect(server.wsEndpoint(), {
    timeout: 5000
  });
  cleanup.defer(async () => {
    await browser.close();
  });
  return { browser, report };
};

type HostEvent =
  | {
      readonly method: "ui/notifications/tool-cancelled";
      readonly params: { readonly reason: string };
    }
  | {
      readonly method: "ui/notifications/tool-result";
      readonly params: {
        readonly isError?: boolean;
        readonly structuredContent?: { readonly project?: string };
      };
    }
  | {
      readonly method: "ui/notifications/tool-input";
      readonly params: { readonly arguments: { readonly project?: string } };
    }
  | {
      readonly method: "ui/notifications/host-context-changed";
      readonly params:
        | { readonly theme: string }
        | { readonly displayMode: "inline" };
    }
  | { readonly id: "ping"; readonly method: "ping" }
  | { readonly id: "teardown"; readonly method: "ui/resource-teardown" }
  | {
      readonly result: {
        readonly content: readonly {
          readonly type: "text";
          readonly text: string;
        }[];
        readonly isError?: boolean;
        readonly _meta?: {
          readonly "lean-mcp/project": {
            readonly requested: string;
            readonly canonical: string;
          };
        };
        readonly structuredContent?: {
          readonly project?: string;
          readonly status: string;
          readonly output: string;
        };
      };
    }
  | { readonly error: { readonly code: number; readonly message: string } };

export const openReport = async (
  subtest: TestContext,
  { browser, report }: { browser: Browser; report: string },
  {
    colorScheme = "light",
    hostTheme = null,
    hasTouch = false,
    autoClick = true,
    serverTools = true
  }: {
    colorScheme?: "light" | "dark";
    hostTheme?: "light" | "dark" | null;
    hasTouch?: boolean;
    autoClick?: boolean;
    serverTools?: boolean;
  } = {}
) => {
  const context = await browser.newContext({ colorScheme, hasTouch });
  subtest.after(async () => {
    await context.close();
  });
  const page = await context.newPage();
  await page.clock.install();
  await page.route("http://host.test/**", async (route) => {
    await route.fulfill({
      body: route.request().url().endsWith("/report")
        ? report
        : `<!doctype html>
  <meta charset="utf-8">
  <meta name="color-scheme" content="light dark">
  <iframe title="Lean verification" sandbox="allow-scripts"
    width="680" height="235" style="display:block;border:0"></iframe>
  <output id="trace" data-calls="0" data-initializations="0" hidden></output>
  <script>
    const frame = document.querySelector("iframe");
    const trace = document.getElementById("trace").dataset;
    let call = null;
    const send = (message) =>
      frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");
    window.reportHostSend = (message, ack) => {
      send(message.method === undefined ? { id: call, ...message } : message);
      if (ack !== undefined) send({ id: ack, method: "ping" });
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
      } else if (typeof data.id === "number" || data.id === "teardown" || data.id === "ping") {
        document.getElementById("trace").setAttribute("data-" + data.id, JSON.stringify(data.result));
      }
    });
    frame.src = "/report";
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
  const waitForToolCall = async (count = 1) => {
    await trace
      .and(page.locator(`[data-calls="${count}"][data-params]`))
      .waitFor({ state: "attached" });
  };
  await trace
    .and(page.locator('[data-ready="true"]'))
    .waitFor({ state: "attached" });
  if (serverTools && autoClick) {
    await waitForStatus("Ready. Select Verify to run the package check.");
    await verify.and(frame.locator(":enabled")).dispatchEvent("click");
    await waitForToolCall();
  }
  let notificationId = 0;
  const send = async (event: HostEvent) => {
    let ack: number | undefined;
    if ("params" in event) {
      notificationId += 1;
      ack = notificationId;
    }
    await page.evaluate(
      `window.reportHostSend(${JSON.stringify(event)}, ${JSON.stringify(ack)})`
    );
    const reply = "id" in event ? event.id : ack;
    if (reply !== undefined) {
      await trace
        .and(page.locator(`[data-${reply}="{}"]`))
        .waitFor({ state: "attached" });
    }
  };
  return {
    page,
    frame,
    status,
    trace,
    verify,
    waitForStatus,
    host: { send, waitForToolCall }
  };
};
