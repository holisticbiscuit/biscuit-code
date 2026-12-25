import { describe, expect, it } from "vite-plus/test";

import { buildBugReportUrl } from "./bugReportUrl.ts";

describe("buildBugReportUrl", () => {
  it("drops the oldest log lines until the URL fits", () => {
    const logs = Array.from({ length: 40 }, (_, index) => `${index} ${"x".repeat(300)}`);
    const result = buildBugReportUrl({ title: "t", version: "1.0.0", environment: "web", logs });
    expect(result.url.length).toBeLessThanOrEqual(7_000);
    expect(result.logs.at(-1)).toBe(logs.at(-1));
    expect(result.logs.length).toBeLessThan(40);
    expect(new URL(result.url).searchParams.get("template")).toBe("bug_report.yml");
  });

  it.each([
    { name: "900 Japanese characters", title: "t", description: "\u3042".repeat(900) },
    { name: "800 emoji", title: "t", description: "\u{1F600}".repeat(800) },
    { name: "a 9,000-character title", title: "x".repeat(9_000), description: "it broke" },
    // The length cap lands between the two halves of the emoji.
    { name: "an emoji on the cap", title: "t", description: `${"x".repeat(2_999)}\u{1F600}` },
  ])("cuts the typed text at a whole character so $name fits", ({ title, description }) => {
    const { url } = buildBugReportUrl({ title, description, version: "1.0.0", environment: "web" });
    expect(url.length).toBeLessThanOrEqual(7_000);
    expect(url).not.toContain("%EF%BF%BD");
    const params = new URL(url).searchParams;
    expect(title.startsWith(params.get("title") ?? "?")).toBe(true);
    expect(description.startsWith(params.get("actual") || "?")).toBe(true);
  });
});
