import assert from "node:assert/strict";
import { test } from "node:test";

import { runPhase } from "../packages/verification/src/lean-process.ts";
import { createOutputCapture } from "../packages/verification/src/verification-output.ts";

const longLog = "x".repeat(1_048_699);
const truncationNotice = "[output truncated]";

const captureOutput = (stdout: string, stderr = "", code = 0) => {
  const capture = createOutputCapture({ collectDiagnostics: true });
  for (const [stream, text] of [
    [capture.stdout, stdout],
    [capture.stderr, stderr]
  ] as const) {
    const bytes = Buffer.from(text);
    for (let offset = 0; offset < bytes.length; offset += 8191) {
      stream(bytes.subarray(offset, offset + 8191));
    }
  }
  return capture.finish({ kind: "exited", code }).output;
};

await test("bounded output preserves Lean check results", async (context) => {
  await context.test(
    "file diagnostics survive split UTF-8 and oversized output",
    () => {
      const capture = createOutputCapture({
        collectDiagnostics: true,
        source: "/project/Sub/Example.lean"
      });
      const message = {
        fileName: "/project/Sub/Example.lean",
        pos: { line: 2, column: 3 },
        severity: "error",
        data: "오류🙂"
      };
      const record = JSON.stringify(message);
      const bytes = Buffer.from(record);
      const split = bytes.indexOf("🙂") + 1;
      capture.stdout(
        Buffer.from(
          `{bad json}\n${JSON.stringify({ ...message, fileName: "/other/Example.lean" })}\n`
        )
      );
      capture.stdout(Buffer.from(`{"data":"${longLog}`));
      capture.stdout(Buffer.from('"}\n'));
      capture.stdout(bytes.subarray(0, split));
      capture.stdout(bytes.subarray(split));
      const { output, messages } = capture.finish({ kind: "exited", code: 1 });
      assert.ok(output.includes(truncationNotice));
      assert.ok(output.endsWith("Sub/Example.lean:2:3: error: 오류🙂"));
      assert.deepEqual(messages, {
        diagnostics: [
          {
            file: "Sub/Example.lean",
            line: 2,
            column: 3,
            severity: "error",
            message: "오류🙂"
          }
        ],
        diagnosticsTruncated: true
      });
    }
  );

  await context.test(
    "clipping a message keeps complete Unicode characters",
    () => {
      const capture = createOutputCapture({
        collectDiagnostics: true,
        source: "/project/Test.lean"
      });
      const text = "x".repeat(4095);
      capture.stdout(
        Buffer.from(
          JSON.stringify({
            fileName: "Test.lean",
            pos: { line: 1, column: 0 },
            severity: "warning",
            data: `${text}🙂`
          })
        )
      );
      const { output, messages } = capture.finish({ kind: "exited", code: 0 });
      assert.equal(messages?.diagnosticsTruncated, true);
      assert.equal(messages?.diagnostics[0].message, text);
      assert.ok(output.endsWith("🙂"));
    }
  );

  await context.test("success with a long log", () => {
    const output = captureOutput(`check started\n${longLog}\ncheck complete\n`);
    assert.ok(output.startsWith("check started\n"));
    assert.ok(output.includes(truncationNotice));
    assert.ok(output.endsWith("\ncheck complete"));
    assert.ok(Buffer.byteLength(output) <= 512 * 1024 + 64);
  });

  await context.test("drops a partial UTF-8 character at the head end", () => {
    const complete = "한🙂";
    const padding = 64 * 1024 - Buffer.byteLength(complete) - 2;
    const output = captureOutput(
      `${" ".repeat(padding) + complete}글\n${longLog}`
    );
    assert.ok(!output.includes("\uFFFD"), "The head contains U+FFFD.");
    assert.ok(output.includes(`${complete}\n${truncationNotice}\n`));
  });

  await context.test(
    "drops a partial UTF-8 character at the tail start",
    () => {
      const complete = "한🙂";
      const end = "끝";
      const padding = 448 * 1024 - Buffer.byteLength(complete + end) - 1;
      const output = captureOutput(
        `${longLog}말${complete}${" ".repeat(padding)}${end}`
      );
      assert.ok(!output.includes("\uFFFD"), "The tail contains U+FFFD.");
      assert.ok(output.includes(`\n${truncationNotice}\n${complete}`));
      assert.ok(output.endsWith(end));
    }
  );

  await context.test(
    "keeps UTF-8 characters that align with the output limits",
    () => {
      const head = "한🙂";
      const tail = "💡끝";
      const headPadding = 64 * 1024 - Buffer.byteLength(head);
      const tailPadding = 448 * 1024 - Buffer.byteLength(tail) - 1;
      const output = captureOutput(
        `${
          " ".repeat(headPadding) +
          head +
          longLog +
          tail +
          " ".repeat(tailPadding)
        }x`
      );
      assert.ok(output.includes(`${head}\n${truncationNotice}\n${tail}`));
    }
  );

  await context.test("failure with long logs and diagnostics", () => {
    const output = captureOutput(
      `${longLog}\ncheck log complete\n`,
      `Fixture.lean:2:1: error: failed proof\n${
        longLog
      }\nexpected a proof of True\n`,
      1
    );
    assert.equal(output.split(truncationNotice).length, 3);
    assert.ok(
      output.includes(
        "\ncheck log complete\nFixture.lean:2:1: error: failed proof\n"
      )
    );
    assert.ok(output.endsWith("\nexpected a proof of True"));
    assert.ok(Buffer.byteLength(output) <= 1024 * 1024 + 64);
  });

  await context.test("retains middle diagnostics from both streams", () => {
    const output = captureOutput(
      `${
        longLog
      }\nerror: Fixture.lean:9:2: failed replay\nexpected True\nreplay details\n${
        longLog
      }`,
      `${
        longLog
      }\nFixture.lean:12:4: error: type mismatch\n  expected Nat\n  got String\n${
        longLog
      }`,
      1
    );
    assert.equal(output.split("[retained diagnostics]").length, 3);
    assert.ok(
      output.includes("error: Fixture.lean:9:2: failed replay\nexpected True")
    );
    assert.ok(
      output.includes("Fixture.lean:12:4: error: type mismatch\n  expected Nat")
    );
    assert.ok(Buffer.byteLength(output) <= 1024 * 1024 + 512);
  });

  await context.test("keeps a critical seventeenth middle diagnostic", () => {
    const earlier = Array.from(
      { length: 16 },
      (_, index) => `error: earlier diagnostic ${index + 1}\n`
    );
    const critical =
      "Fixture.lean:17:4: error: critical diagnostic seventeen\nexpected Nat\ngot String";
    const output = captureOutput(
      `${longLog}\n${earlier.join("")}${critical}\n${longLog}`,
      "",
      1
    );
    for (const diagnostic of earlier) {
      assert.ok(output.includes(diagnostic));
    }
    assert.ok(output.includes(critical));
    assert.ok(!output.includes("diagnostics dropped by byte budget"));
  });

  await context.test(
    "raw head and tail diagnostics do not spend the byte budget",
    () => {
      const head = Array.from(
        { length: 50 },
        (_, index) =>
          `${`error: head ${String(index + 1).padStart(2, "0")}`.padEnd(
            1023
          )}\n`
      );
      const tail = Array.from(
        { length: 50 },
        (_, index) =>
          `${`error: tail ${String(index + 1).padStart(2, "0")}`.padEnd(
            1023
          )}\n`
      );
      const output = captureOutput(
        `${head.join("")}${
          longLog
        }\nerror: middle diagnostic\ncontext one\ncontext two\n${
          longLog
        }\n${tail.join("")}`,
        "",
        1
      );
      assert.ok(output.includes("error: head 50"));
      assert.ok(output.includes("error: tail 50"));
      assert.ok(
        output.includes(
          "[retained diagnostics]\nerror: middle diagnostic\ncontext one\ncontext two\n[end retained diagnostics]"
        )
      );
    }
  );

  await context.test(
    "counts budget drops and keeps later diagnostics that fit",
    () => {
      const diagnostics = Array.from(
        { length: 48 },
        (_, index) =>
          `${`error: fixed ${String(index + 1).padStart(2, "0")}`.padEnd(
            1023
          )}\n`
      );
      const output = captureOutput(
        `${longLog}\nerror: oversized diagnostic ${longLog}\n${diagnostics.join(
          ""
        )}error: fits after overflow\ncontext one\ncontext two\n${longLog}`,
        "",
        1
      );
      assert.ok(output.includes("error: oversized diagnostic "));
      assert.ok(output.includes("[diagnostic line truncated]"));
      assert.ok(output.includes("error: fixed 46"));
      assert.ok(!output.includes("error: fixed 47"));
      assert.ok(!output.includes("error: fixed 48"));
      assert.ok(output.includes("error: fits after overflow"));
      assert.ok(output.includes("[diagnostics dropped by byte budget: 2]"));
      assert.ok(Buffer.byteLength(output) <= 512 * 1024 + 48 * 1024 + 128);
    }
  );

  await context.test(
    "drops a partial UTF-8 character at a clipped diagnostic line end",
    () => {
      const header = "error: ";
      const complete = "한🙂";
      const padding = 1024 - Buffer.byteLength(header + complete) - 2;
      const output = captureOutput(
        "stdout 한🙂\n",
        `${longLog}\n${header}${" ".repeat(padding)}${complete}💡\n${longLog}`,
        1
      );
      assert.ok(output.startsWith("stdout 한🙂\n"));
      assert.ok(!output.includes("\uFFFD"), "The diagnostic contains U+FFFD.");
      assert.ok(output.includes(`${complete} [diagnostic line truncated]\n`));
    }
  );

  await context.test("joins short UTF-8 streams with one newline", () => {
    const stdout = "check complete 한🙂";
    const stderr = "short diagnostic 끝💡";
    const expected = `${stdout}\n${stderr}`;
    assert.equal(captureOutput(`${stdout}\n`, `${stderr}\n`), expected);
    assert.equal(captureOutput(stdout, stderr), expected);
  });

  await context.test(
    "long output does not preempt the phase timeout",
    { skip: process.platform !== "linux", timeout: 15_000 },
    async () => {
      const started = performance.now();
      const result = await runPhase(
        {
          phase: "lean version",
          executable: "/bin/sh",
          args: ["-c", "head -c 1048699 /dev/zero | tr '\\000' x; sleep 20"]
        },
        { signal: context.signal, clock: globalThis }
      );
      assert.equal(result.code, null);
      assert.equal(
        result.timeoutNotice,
        "lean version timed out after 5 seconds."
      );
      assert.ok(
        result.output.startsWith(
          `lean version timed out after 5 seconds.\n${truncationNotice}\n`
        )
      );
      const elapsed = performance.now() - started;
      assert.ok(
        elapsed >= 4500 && elapsed < 15_000,
        `Unexpected probe duration: ${elapsed}`
      );
    }
  );
});
