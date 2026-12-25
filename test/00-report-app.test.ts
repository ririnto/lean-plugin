import assert from "node:assert/strict";
import path from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";

import type { FrameLocator } from "playwright-core";
import { z } from "zod";

import {
  openReport,
  reportSkip,
  startReportHost
} from "./support/report-host.ts";

const toolError = "Install the <em>Lean toolchain</em> before retrying.";

const reportColors = async ({ frame }: { frame: FrameLocator }) =>
  z.tuple([z.string(), z.string(), z.string()]).parse(
    await frame.locator("html").evaluate(`[
      getComputedStyle(document.documentElement).backgroundColor,
      getComputedStyle(document.querySelector("main")).color,
      getComputedStyle(document.querySelector("#verify")).backgroundColor
    ]`)
  );

const passed = {
  result: {
    content: [
      {
        type: "text",
        text: JSON.stringify({ status: "passed", output: "Lake check passed." })
      }
    ]
  }
} as const;

await test(
  "the packaged verification report follows the MCP Apps host lifecycle",
  { concurrency: 2, timeout: 60_000 },
  async (context) => {
    const skip = reportSkip;
    await using cleanup = new AsyncDisposableStack();
    const fixture = skip === false ? await startReportHost(cleanup) : null;
    const open = async (
      subtest: TestContext,
      options?: Parameters<typeof openReport>[2]
    ) => {
      assert.ok(fixture !== null);
      return await openReport(subtest, fixture, options);
    };
    const scenario = async (
      name: string,
      run: (subtest: TestContext) => Promise<void>
    ) => {
      await context.test(name, { skip }, run);
    };
    await scenario(
      "a host without serverTools keeps verification unavailable",
      async (subtest) => {
        const { frame, host, trace, verify, waitForStatus } = await open(
          subtest,
          { serverTools: false }
        );
        await host.send({
          method: "ui/notifications/tool-input",
          params: { arguments: { project: "/srv/Lean" } }
        });
        const disabled = await verify.isDisabled();
        await verify.dispatchEvent("click");
        await host.send({ id: "ping", method: "ping" });
        assert.equal(await trace.getAttribute("data-calls"), "0");
        assert.ok(disabled);
        await waitForStatus("Lean verification is unavailable.");
        const reason = frame.locator("pre");
        assert.ok(await reason.isVisible());
        assert.equal(
          await reason.textContent(),
          "This host does not support app-initiated server tool calls."
        );
      }
    );
    await scenario(
      "a dark host overrides a light browser and can change the open report",
      async (subtest) => {
        const browserTheme = await open(subtest);
        const light = await reportColors(browserTheme);
        await browserTheme.page.emulateMedia({ colorScheme: "dark" });
        const dark = await reportColors(browserTheme);
        const report = await open(subtest, { hostTheme: "dark" });
        assert.deepEqual(await reportColors(report), dark);
        assert.ok(dark.every((color, index) => color !== light[index]));
        await report.host.send({
          method: "ui/notifications/host-context-changed",
          params: { displayMode: "inline" }
        });
        assert.deepEqual(await reportColors(report), dark);
        await report.host.send({
          method: "ui/notifications/host-context-changed",
          params: { theme: "light" }
        });
        assert.deepEqual(await reportColors(report), light);
        await report.host.send({
          method: "ui/notifications/host-context-changed",
          params: { theme: "dark" }
        });
        assert.deepEqual(await reportColors(report), dark);
        assert.equal(
          await report.trace.getAttribute("data-initializations"),
          "1"
        );
        assert.equal(await report.trace.getAttribute("data-calls"), "1");
        await report.host.send(passed);
        await report.waitForStatus("Verification passed.");
      }
    );
    await scenario(
      "a light host overrides a dark browser and an unsupported theme restores the browser",
      async (subtest) => {
        const report = await open(subtest, {
          colorScheme: "dark",
          hostTheme: "light"
        });
        const browserTheme = await open(subtest);
        assert.deepEqual(
          await reportColors(report),
          await reportColors(browserTheme)
        );
        await browserTheme.page.emulateMedia({ colorScheme: "dark" });
        await report.host.send({
          method: "ui/notifications/host-context-changed",
          params: { theme: "sepia" }
        });
        assert.deepEqual(
          await reportColors(report),
          await reportColors(browserTheme)
        );
        assert.equal(
          await report.trace.getAttribute("data-initializations"),
          "1"
        );
      }
    );
    await Promise.all(
      (["light", "dark"] as const).map(async (color) => {
        await scenario(
          `a long verification stays pending in ${color} mode`,
          async (subtest) => {
            const { page, frame, host, trace, verify, waitForStatus } =
              await open(subtest, { colorScheme: color });
            await page.clock.fastForward(31_000);
            await waitForStatus(
              "Verification is still running after 30 seconds."
            );
            await page.clock.fastForward(660_000);
            assert.ok(await verify.isDisabled());
            await verify.dispatchEvent("click");
            await verify.dispatchEvent("click");
            await host.send({ id: "ping", method: "ping" });
            assert.equal(await trace.getAttribute("data-calls"), "1");
            const screenshots = process.env.LEAN_PLUGIN_REPORT_SCREENSHOTS;
            if (screenshots !== undefined) {
              await page.locator("iframe").screenshot({
                path: path.join(screenshots, `verification-notice-${color}.png`)
              });
            }
            await host.send(passed);
            await waitForStatus("Verification passed.");
            assert.equal(
              await frame.locator("pre").textContent(),
              "Lake check passed."
            );
            assert.ok(await verify.isEnabled());
          }
        );
      })
    );
    await scenario(
      "stopping a wait ignores its old result and requires reopening",
      async (subtest) => {
        const { page, frame, host, status, trace, verify, waitForStatus } =
          await open(subtest);
        const stop = frame.getByRole("button", {
          name: "Stop waiting",
          includeHidden: true
        });
        const abandoned =
          "Stopped waiting. The check might still be running. Reopen this report to run another check.";
        await stop.press("Enter");
        await waitForStatus(abandoned);
        assert.ok(await stop.isHidden());
        assert.equal(await status.and(frame.locator(":focus")).count(), 1);
        await page.clock.fastForward(31_000);
        await host.send(passed);
        await verify.dispatchEvent("click");
        await host.send({ id: "ping", method: "ping" });
        assert.equal(await status.textContent(), abandoned);
        assert.ok(await frame.locator("pre").isHidden());
        assert.ok(await verify.isDisabled());
        assert.equal(await trace.getAttribute("data-cancelled"), null);
        assert.equal(await trace.getAttribute("data-calls"), "1");
        await page.reload();
        await waitForStatus("Ready. Select Verify to run lean_verify.");
        assert.ok(await stop.isHidden());
        await verify.click();
        await host.waitForToolCall();
        await host.send(passed);
        await waitForStatus("Verification passed.");
      }
    );
    await scenario(
      "forwards the selected project only on manual verification",
      async (subtest) => {
        const { frame, host, trace, verify, waitForStatus } = await open(
          subtest,
          { autoClick: false }
        );
        const project = "/srv/Lean A";
        await host.send({
          method: "ui/notifications/tool-input",
          params: { arguments: { project } }
        });
        assert.equal(await trace.getAttribute("data-calls"), "0");
        assert.equal(
          await frame.locator("#project").textContent(),
          `Project: ${project}`
        );
        await verify.click();
        await host.waitForToolCall();
        assert.deepEqual(
          JSON.parse((await trace.getAttribute("data-params")) ?? "null"),
          { name: "lean_verify", arguments: { project } }
        );
        await host.send({
          result: {
            content: [],
            structuredContent: { project, status: "passed", output: "ok" }
          }
        });
        await waitForStatus("Verification passed.");
        assert.equal(
          await frame.locator("pre").textContent(),
          `Project: ${project}\nok`
        );
        await host.send({
          method: "ui/notifications/tool-input",
          params: { arguments: { project: "" } }
        });
        assert.ok(await verify.isDisabled());
      }
    );
    await scenario(
      "wraps the exact path and verifies the edited value only on keyboard activation",
      async (subtest) => {
        const { frame, page, host, trace, verify, waitForStatus } = await open(
          subtest,
          { autoClick: false }
        );
        const field = frame.getByRole("textbox", {
          name: "Project path (optional)"
        });
        const initial = "/srv/A";
        const project = `/srv/공백  예제/${"LongName".repeat(20)}/끝 `;
        await host.send({
          method: "ui/notifications/tool-input",
          params: { arguments: { project: initial } }
        });
        assert.equal(await field.inputValue(), initial);
        await field.fill(project);
        await host.send({
          method: "ui/notifications/tool-result",
          params: { structuredContent: { project: initial } }
        });
        assert.equal(await field.inputValue(), project);
        const preview = frame.locator("#project");
        assert.equal(await preview.textContent(), `Project: ${project}`);
        await page.addStyleTag({ content: "iframe { width: 320px; }" });
        assert.equal(
          await preview.evaluate(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth"
          ),
          true
        );
        await field.press("Tab");
        assert.equal(await verify.and(frame.locator(":focus")).count(), 1);
        assert.equal(await trace.getAttribute("data-calls"), "0");
        await page.keyboard.press("Enter");
        await host.waitForToolCall();
        assert.deepEqual(
          JSON.parse((await trace.getAttribute("data-params")) ?? "null"),
          { name: "lean_verify", arguments: { project } }
        );
        assert.ok(!(await field.isEditable()));
        await host.send({
          result: {
            content: [],
            structuredContent: { project, status: "passed", output: "ok" }
          }
        });
        await waitForStatus("Verification passed.");
        await field.fill("/srv/B");
        assert.ok(await frame.locator("pre").isHidden());
        assert.equal(await trace.getAttribute("data-calls"), "1");
      }
    );
    await scenario(
      "never submits a cleared or invalid path as the default",
      async (subtest) => {
        const { frame, host, trace, verify, waitForStatus } = await open(
          subtest,
          { autoClick: false, hasTouch: true }
        );
        const field = frame.getByLabel("Project path (optional)");
        await host.send({
          method: "ui/notifications/tool-result",
          params: { structuredContent: { project: "/srv/A" } }
        });
        await field.fill("");
        assert.ok(await verify.isDisabled());
        await verify.dispatchEvent("click");
        await field.fill("/a/../b");
        assert.ok(await verify.isDisabled());
        await verify.dispatchEvent("click");
        await host.send({ id: "ping", method: "ping" });
        assert.equal(await trace.getAttribute("data-calls"), "0");
        const project = "/srv/Not approved";
        await field.fill(project);
        const target = await verify.boundingBox();
        assert.ok(target && target.height >= 44 && target.width >= 44);
        await verify.tap();
        await host.waitForToolCall();
        assert.deepEqual(
          JSON.parse((await trace.getAttribute("data-params")) ?? "null"),
          { name: "lean_verify", arguments: { project } }
        );
        await host.send({
          result: {
            isError: true,
            content: [],
            structuredContent: { status: "invalid_input", output: "Denied" }
          }
        });
        await waitForStatus("Verification invalid_input.");
        assert.equal(await field.inputValue(), project);
        await field.fill("");
        assert.ok(await verify.isDisabled());
        assert.equal(await trace.getAttribute("data-calls"), "1");
      }
    );
    await scenario(
      "binds canonical results to the submitted path without guessing aliases",
      async (subtest) => {
        const { frame, host, verify, waitForStatus } = await open(subtest, {
          autoClick: false
        });
        const requested = "/tmp/Lean";
        const canonical = "/private/tmp/Lean";
        const field = frame.getByLabel("Project path (optional)");
        await field.fill(requested);
        await host.send({
          method: "ui/notifications/tool-input",
          params: { arguments: { project: "/srv/late" } }
        });
        assert.equal(await field.inputValue(), requested);
        const result = {
          content: [],
          structuredContent: {
            project: canonical,
            status: "passed",
            output: "ok"
          }
        };
        await verify.click();
        await host.waitForToolCall();
        await host.send({ result });
        await waitForStatus("The verification request could not be completed.");
        assert.equal(
          await frame.locator("pre").textContent(),
          "The result does not match the selected project."
        );
        await verify.click();
        await host.waitForToolCall(2);
        await host.send({
          result: {
            ...result,
            _meta: { "lean-mcp/project": { requested, canonical } }
          }
        });
        await waitForStatus("Verification passed.");
        assert.equal(
          await frame.locator("pre").textContent(),
          `Project: ${canonical}\nok`
        );
      }
    );
    await scenario(
      "a cancelled opener cannot be revived by a late prefill or response",
      async (subtest) => {
        const { host, frame, verify, waitForStatus } = await open(subtest);
        await host.send({
          method: "ui/notifications/tool-cancelled",
          params: { reason: "Cancelled" }
        });
        await host.send({
          method: "ui/notifications/tool-result",
          params: { structuredContent: { project: "/srv/A" } }
        });
        await host.send(passed);
        await host.send({ id: "ping", method: "ping" });
        await waitForStatus("Reopen the report");
        assert.ok(await verify.isDisabled());
        assert.ok(await frame.locator("pre").isHidden());
      }
    );
    await scenario(
      "uses the opener result and discards a check on project change",
      async (subtest) => {
        const { host, trace, verify, waitForStatus, frame } = await open(
          subtest,
          { autoClick: false }
        );
        await host.send({
          method: "ui/notifications/tool-result",
          params: { structuredContent: { project: "/srv/A" } }
        });
        await verify.click();
        await host.waitForToolCall();
        assert.deepEqual(
          JSON.parse((await trace.getAttribute("data-params")) ?? "null"),
          { name: "lean_verify", arguments: { project: "/srv/A" } }
        );
        await host.send({
          method: "ui/notifications/tool-input",
          params: { arguments: { project: "/srv/B" } }
        });
        await host.send(passed);
        await host.send({ id: "ping", method: "ping" });
        await waitForStatus("Reopen the report");
        assert.ok(await frame.locator("pre").isHidden());
        assert.ok(await verify.isDisabled());
      }
    );
    await scenario(
      "a short response completes without a later notice",
      async (subtest) => {
        const { page, host, status, trace, verify, waitForStatus } =
          await open(subtest);
        await waitForStatus("Verification is running…");
        assert.deepEqual(
          JSON.parse((await trace.getAttribute("data-params")) ?? "null"),
          {
            arguments: {},
            name: "lean_verify"
          }
        );
        await host.send(passed);
        await waitForStatus("Verification passed.");
        await page.clock.fastForward(31_000);
        assert.equal(await status.textContent(), "Verification passed.");
        assert.ok(await verify.isEnabled());
      }
    );
    await scenario(
      "a structured verification result keeps its status and output",
      async (subtest) => {
        const { frame, host, verify, waitForStatus } = await open(subtest);
        await host.send({
          result: {
            isError: true,
            content: [],
            structuredContent: {
              status: "unavailable",
              output: "The Lean toolchain is unavailable."
            }
          }
        });
        await waitForStatus("Verification unavailable.");
        assert.equal(
          await frame.locator("pre").textContent(),
          "The Lean toolchain is unavailable."
        );
        assert.ok(await verify.isEnabled());
      }
    );
    await Promise.all(
      (
        [
          ["JSON text", passed.result],
          [
            "structured content",
            {
              content: [],
              structuredContent: {
                status: "passed",
                output: "Lake check passed."
              }
            }
          ]
        ] as const
      ).map(async ([format, result]) => {
        await scenario(
          `a tool error cannot confirm a passing proof in ${format}`,
          async (subtest) => {
            const { host, status, verify } = await open(subtest);
            await host.send({ result: { ...result, isError: true } });
            await host.send({ id: "ping", method: "ping" });
            assert.equal(
              await status.textContent(),
              "The verification request could not be completed."
            );
            assert.ok(await verify.isEnabled());
          }
        );
      })
    );
    await scenario(
      "a malformed structured failure cannot fall back to passing text",
      async (subtest) => {
        const { host, frame, verify, waitForStatus } = await open(subtest);
        await host.send({
          result: {
            ...passed.result,
            structuredContent: { status: "failed" }
          }
        });
        await waitForStatus("The verification request could not be completed.");
        assert.ok(await verify.isEnabled());
        await verify.click();
        await host.waitForToolCall(2);
        await host.send(passed);
        await waitForStatus("Verification passed.");
        assert.equal(
          await frame.locator("pre").textContent(),
          "Lake check passed."
        );
      }
    );
    await scenario(
      "a tool execution error appears as literal text",
      async (subtest) => {
        const { page, frame, host, status, verify, waitForStatus } =
          await open(subtest);
        assert.ok(await verify.isDisabled());
        await host.send({
          result: {
            isError: true,
            content: [{ type: "text", text: toolError }]
          }
        });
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
    await scenario(
      "a host error appears after the long-wait notice",
      async (subtest) => {
        const { page, frame, host, verify, waitForStatus } =
          await open(subtest);
        await page.clock.fastForward(31_000);
        await waitForStatus("Verification is still running after 30 seconds.");
        await host.send({
          error: { code: -32_000, message: "Host refused the tool call." }
        });
        await waitForStatus("The verification request could not be completed.");
        assert.equal(
          await frame.locator("pre").textContent(),
          "Host refused the tool call."
        );
        assert.ok(await verify.isEnabled());
      }
    );
    await Promise.all(
      (
        [
          ["teardown", "teardown closes a pending verification"],
          ["pagehide", "pagehide closes a pending connection"]
        ] as const
      ).map(async ([action, name]) => {
        await scenario(name, async (subtest) => {
          const { page, frame, host, status, trace, verify, waitForStatus } =
            await open(subtest);
          await (action === "teardown"
            ? host.send({ id: "teardown", method: "ui/resource-teardown" })
            : frame
                .locator("body")
                .evaluate("window.dispatchEvent(new Event('pagehide'))"));
          await waitForStatus("Connection to the MCP Apps host closed.");
          await page.clock.fastForward(660_000);
          await host.send(passed);
          await verify.dispatchEvent("click");
          assert.equal(
            await status.textContent(),
            "Connection to the MCP Apps host closed."
          );
          assert.ok(await verify.isDisabled());
          assert.equal(await trace.getAttribute("data-calls"), "1");
        });
      })
    );
  }
);
