import { describe, expect, it } from "vite-plus/test";

import { clampGhostLabel, ghostHtml, ghostPosition } from "./DesktopDragGhost.ts";

describe("drag ghost", () => {
  it("escapes a thread title so it renders as text", () => {
    const html = ghostHtml(`<img src=x onerror="alert(1)"> & 'quotes'`);
    expect(html).not.toContain("<img");
    expect(html).toContain("&#60;img src=x onerror=&#34;alert(1)&#34;&#62; &#38; &#39;quotes&#39;");
  });

  it("shortens long titles", () => {
    expect(clampGhostLabel("  New session  ")).toBe("New session");
    const long = clampGhostLabel("x".repeat(200));
    expect(long).toHaveLength(60);
    expect(long.endsWith("…")).toBe(true);
  });

  it("puts the chip just below and right of the cursor, on whole pixels", () => {
    expect(ghostPosition({ x: 100.4, y: -20.6 })).toEqual({ x: 112, y: -9 });
  });
});
