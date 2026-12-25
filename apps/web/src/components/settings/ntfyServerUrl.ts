/** Mirrors the server's rule (apps/server/src/mcp/mcpUpstreamDestination.ts): https anywhere, http only to this machine, no userinfo. */
export function isAllowedNtfyServerUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return (
    url.protocol === "http:" &&
    (host === "localhost" ||
      host.endsWith(".localhost") ||
      // An address, not a name such as 127.example.com; the URL parser has already checked its range.
      /^127(\.\d+){3}$/.test(host) ||
      host === "::1")
  );
}

// 32 letters, so each random byte picks one without bias.
const TOPIC_LETTERS = "abcdefghijklmnopqrstuvwxyz234567";

/** A topic nobody can guess (120 random bits): on a public ntfy server the topic is the only secret. */
export const randomNtfyTopic = () =>
  `biscuit-${Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) =>
    TOPIC_LETTERS.charAt(byte & 31),
  ).join("")}`;
