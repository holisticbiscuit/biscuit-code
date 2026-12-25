import { describe, expect, it } from "vite-plus/test";

import { isAllowedNtfyServerUrl, randomNtfyTopic } from "./ntfyServerUrl";

describe("isAllowedNtfyServerUrl", () => {
  it("allows https anywhere and http to loopback", () => {
    expect(isAllowedNtfyServerUrl("https://ntfy.sh")).toBe(true);
    expect(isAllowedNtfyServerUrl("http://localhost:8080")).toBe(true);
    expect(isAllowedNtfyServerUrl("http://127.0.0.1:2586")).toBe(true);
  });

  it("rejects no scheme, other schemes, plain http elsewhere and userinfo", () => {
    for (const text of [
      "ntfy.sh",
      "localhost:8080",
      "ftp://ntfy.sh",
      "http://169.254.169.254",
      "http://ntfy.example.com",
      "http://127.evil.com",
      "https://user:pass@ntfy.sh",
    ]) {
      expect(isAllowedNtfyServerUrl(text), text).toBe(false);
    }
  });
});

it("makes a topic ntfy accepts that differs on every call", () => {
  const topics = Array.from({ length: 20 }, randomNtfyTopic);
  for (const topic of topics) expect(topic).toMatch(/^biscuit-[a-z2-7]{24}$/);
  expect(new Set(topics).size).toBe(20);
});
