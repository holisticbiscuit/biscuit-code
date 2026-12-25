import { describe, expect, it } from "vite-plus/test";

import { scrubLogTail } from "./BugReportLog.ts";

describe("scrubLogTail", () => {
  it("keeps only the newest failed spans, summarized and scrubbed", () => {
    const ok = JSON.stringify({ name: "ok", status: { code: "0" } });
    const failed = (name: string, cause: string) =>
      JSON.stringify({
        name,
        startTimeUnixNano: "1797460413505500000",
        exit: { _tag: "Failure", cause },
      });
    const status = JSON.stringify({ name: "http", status: { code: "2", message: "502 bad" } });
    const raw = [
      failed("old", "x"),
      ok,
      failed("Store.read", "a@b.com missing\n  at x"),
      status,
      "{bad",
    ].join("\n");
    expect(scrubLogTail(raw, 2)).toEqual([
      "2026-12-16T22:33:33.505Z Store.read: [redacted] missing",
      "? http: 502 bad",
    ]);
  });

  it("redacts sensitive values", () => {
    const raw = JSON.stringify({
      name: "x",
      startTimeUnixNano: "1797460413505500000",
      exit: { _tag: "Failure", cause: "cannot open /home/secretuser/app" },
    });
    expect(scrubLogTail(raw, 5, ["/home/secretuser"])[0]).not.toContain("secretuser");
  });

  it("redacts host names, URLs, addresses and credentials, whatever the case of a known value", () => {
    const raw = [
      "host the-arc-pc unreachable",
      "connect ECONNREFUSED the-arc-pc.tail4565b9.ts.net:3773",
      "repository https://github.com/orthearc/arc-juce.git not found",
      "password=hunter2secret token=abc123def456 at host 192.168.1.20",
      "Authorization: Bearer abcdef0123456789abcdef0123",
    ]
      .map((cause) => JSON.stringify({ name: "x", exit: { _tag: "Failure", cause } }))
      .join("\n");
    expect(scrubLogTail(raw, 5, ["THE-ARC-PC"])).toEqual([
      "? x: host [redacted] unreachable",
      "? x: connect ECONNREFUSED [redacted]:3773",
      "? x: repository [redacted] not found",
      "? x: password=[redacted] token=[redacted] at host [redacted]",
      "? x: Authorization: [redacted]",
    ]);
  });

  it("prints a placeholder for a start time that is not a date", () => {
    const raw = JSON.stringify({
      name: "x",
      startTimeUnixNano: "9e30",
      exit: { _tag: "Failure", cause: "boom" },
    });
    expect(scrubLogTail(raw)).toEqual(["? x: boom"]);
  });
});
