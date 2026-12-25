const ISSUE_URL = "https://github.com/holisticbiscuit/biscuit-code/issues/new";
// GitHub rejects very long request URLs; stay well under the limit.
const MAX_URL_CHARS = 7_000;
const MAX_DESCRIPTION_CHARS = 3_000;
// GitHub refuses an issue title longer than this.
const MAX_TITLE_CHARS = 256;

export interface BugReportFields {
  readonly title: string;
  readonly area?: string;
  readonly version: string;
  readonly environment: string;
  readonly description?: string;
  readonly logs?: ReadonlyArray<string>;
}

const encodedLength = (text: string) => new URLSearchParams({ t: text }).toString().length - 2;

/** The start of `text`, in whole code points, that takes at most `budget` characters of a URL. */
function fitEncoded(text: string, budget: number) {
  let kept = "";
  let left = budget;
  for (const point of text) {
    left -= encodedLength(point);
    if (left < 0) break;
    kept += point;
  }
  return kept;
}

/**
 * A prefilled issue-form URL. To fit, the oldest log lines go first, then the end of the
 * description, then the end of the title. `logs` is what was kept.
 */
export function buildBugReportUrl(fields: BugReportFields) {
  const logs = [...(fields.logs ?? [])];
  // By code point: a cut inside an emoji would send a broken character.
  const cut = (text: string, max: number) => Array.from(text).slice(0, max).join("");
  let title = cut(fields.title, MAX_TITLE_CHARS);
  let description = cut(fields.description ?? "", MAX_DESCRIPTION_CHARS);
  const build = () => {
    const url = new URL(ISSUE_URL);
    url.searchParams.set("template", "bug_report.yml");
    url.searchParams.set("title", title);
    if (fields.area) url.searchParams.set("area", fields.area);
    url.searchParams.set("version", fields.version);
    url.searchParams.set("environment", fields.environment);
    if (description) url.searchParams.set("actual", description);
    if (logs.length > 0) url.searchParams.set("logs", logs.join("\n"));
    return url.toString();
  };
  let url = build();
  while (url.length > MAX_URL_CHARS && logs.length > 0) {
    logs.shift();
    url = build();
  }
  // Text outside ASCII takes up to 12 URL characters per character typed.
  if (url.length > MAX_URL_CHARS) {
    description = fitEncoded(
      description,
      encodedLength(description) - (url.length - MAX_URL_CHARS),
    );
    url = build();
  }
  if (url.length > MAX_URL_CHARS) {
    title = fitEncoded(title, encodedLength(title) - (url.length - MAX_URL_CHARS));
    url = build();
  }
  return { url, logs };
}
