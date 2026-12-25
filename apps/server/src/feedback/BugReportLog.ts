import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as NodeOS from "node:os";

import { scrubFeedbackText } from "@t3tools/shared/telemetryScrub";

const LINES = 40;
const LINE_CHARS = 300;
const REDACTED = "[redacted]";

// scrubFeedbackText keeps addresses, private host names and `key=value` secrets. The report goes
// into a public issue, so they go too.
const ADDRESS = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'\x60<>]+/giu,
  /[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:ts\.net|local)\b/giu,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/gu,
];
const CREDENTIAL =
  /((?:password|passwd|token|secret|bearer|authorization|api[_-]?key)["']?(?:\s*[=:]\s*|\s+))(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic)\s+)?[^\s"',;&]+)/giu;

const redactAddressesAndCredentials = (reason: string) =>
  ADDRESS.reduce((text, pattern) => text.replaceAll(pattern, REDACTED), reason).replaceAll(
    CREDENTIAL,
    `$1${REDACTED}`,
  );

function failureLine(line: string): { readonly head: string; readonly reason: string } | null {
  if (!line.includes('"Failure"') && !line.includes('"code":"2"')) return null;
  let span: unknown;
  try {
    span = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof span !== "object" || span === null) return null;
  const { name, startTimeUnixNano, exit, status } = span as {
    name?: unknown;
    startTimeUnixNano?: unknown;
    exit?: { _tag?: unknown; cause?: unknown };
    status?: { code?: unknown; message?: unknown };
  };
  const reason =
    exit?._tag === "Failure" && typeof exit.cause === "string"
      ? exit.cause
      : status?.code === "2" && typeof status.message === "string"
        ? status.message
        : null;
  if (reason === null) return null;
  const nanos = typeof startTimeUnixNano === "string" ? Number(startTimeUnixNano) : NaN;
  // A number can be finite and still no date, and one bad span must not fail the whole report.
  const time = Option.match(DateTime.make(nanos / 1e6), {
    onNone: () => "?",
    onSome: DateTime.formatIso,
  });
  return {
    head: `${time} ${typeof name === "string" ? name : "span"}`,
    reason: reason.split("\n", 1)[0] ?? "",
  };
}

/** The newest failed spans as one-line summaries, each scrubbed: raw spans are mostly noise from the dialog's own requests. */
export function scrubLogTail(
  raw: string,
  maxLines = LINES,
  sensitive: ReadonlyArray<string> = [],
): string[] {
  const failures: NonNullable<ReturnType<typeof failureLine>>[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const summary = failureLine(line);
    if (summary !== null) failures.push(summary);
  }
  // scrubFeedbackText matches a known value in its exact case only; a host name is logged in any.
  const known = sensitive.flatMap((value) => [value, value.toLowerCase(), value.toUpperCase()]);
  return failures.slice(-maxLines).map(
    ({ head, reason }) =>
      scrubFeedbackText(
        // The same window scrubFeedbackText reads, which bounds the cost of these patterns.
        `${head}: ${redactAddressesAndCredentials(reason.slice(0, LINE_CHARS * 4))}`,
        known,
        LINE_CHARS,
      ).text,
  );
}

export const readBugReportLog = Effect.fn("BugReportLog.read")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  // A missing or unreadable log is an empty report, not an error.
  const raw = yield* fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
  return {
    lines: scrubLogTail(raw, LINES, [
      NodeOS.homedir(),
      NodeOS.userInfo().username,
      NodeOS.hostname(),
    ]),
  };
});
