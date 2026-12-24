#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A build step; synchronous Node APIs keep it small.
// Writes the fork's name into the built app. Upstream's source keeps saying "T3 Code", so a merge
// never conflicts over the name and text upstream adds is renamed without anyone touching it.
// Usage: node scripts/brand-output.ts [--check]
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const NAME = "Biscuit Code";
const SHORT_NAME = "Biscuit";

// Names that must stay: upstream's own products and team, and text that saved files, other
// machines or other programs are matched against.
const KEEP = [
  /T3 Code(?=[^`"\n]{0,80}T3 Tools)/, // the notice that this is an unofficial fork
  /T3 Code \((?:Alpha|Beta|Nightly|Dev)\)/, // profile folders and processes of the original app
  /T3 Code \(background compaction\)/, // title that marks Claude sessions to skip
  /T3 Code (?:·|\\u00[Bb]7) (?!v)/, // name of a linked environment's sign-in
  /T3 Code link\b/, // first line of a pairing code
  /(?:Written|Added) by T3 Code/, // marks files and shell lines the app may replace
  /T3 Code Snapshot Animation/,
  /T3 Code (?:SnapShots|GNOME extension|for GitHub)/,
  /T3 Code (?:app for iPhone|phone app|mobile app|widget|on your phone)/, // the store app
  /Disconnect T3 Code in ChatGPT/,
  /Get T3 Code|Enjoying T3 Code|helps T3 Code grow/, // links to upstream's site and repository
  /about T3 Code(?= (?:and send it )?to the T3 team)|anything about T3 Code|report T3 Code problems/,
];
// In the server, the bare name is how the app introduces itself to Codex and other programs.
const KEEP_IN_SERVER = [/(?<!(?:client_name|resource_name):\s?)(?<quote>["'`])T3 Code\k<quote>/];
const SHORT_NAME_NOUNS = {
  client:
    "threads?|tools?|process|operations|system footprint|home|[Ss]erver|desktop|requests zero",
  // Text for agents pairs "T3 thread" and "T3 tool" with the `t3_*` tool names, so it keeps them.
  server: "home|[Ss]erver|desktop",
};

export type Target = keyof typeof SHORT_NAME_NOUNS;

const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** `keep` holds whole messages that stay, such as translations of the messages `KEEP` covers. */
export function makeBrander(target: Target, keep: ReadonlyArray<string> = []) {
  const kept = [
    ...keep.toSorted((a, b) => b.length - a.length).map(escape),
    ...KEEP.map((pattern) => pattern.source),
    ...(target === "server" ? KEEP_IN_SERVER.map((pattern) => pattern.source) : []),
  ].join("|");
  const pattern = new RegExp(
    `(?<kept>${kept})|T3 Code|\\bT3 (?=(?:${SHORT_NAME_NOUNS[target]})\\b)`,
    "g",
  );
  return (text: string) =>
    text.replace(pattern, (match, ...rest) => {
      const groups: { kept?: string } = rest.at(-1);
      if (groups.kept !== undefined) return match;
      return match === "T3 Code" ? NAME : `${SHORT_NAME} `;
    });
}

type Message = string | ReadonlyArray<unknown>;
type Catalog = Record<string, Message>;

function textsOf(message: unknown): string[] {
  if (typeof message === "string") return [message];
  if (Array.isArray(message)) return message.flatMap(textsOf);
  return message && typeof message === "object" ? Object.values(message).flatMap(textsOf) : [];
}

function mapTexts<A>(message: A, change: (text: string) => string): A {
  if (typeof message === "string") return change(message) as A;
  if (Array.isArray(message)) return message.map((part) => mapTexts(part, change)) as A;
  if (message === null || typeof message !== "object") return message;
  return Object.fromEntries(
    Object.entries(message).map(([name, part]) => [name, mapTexts(part, change)]),
  ) as A;
}

/**
 * Translations are looked up by a hash of the English message, so a renamed message needs a new
 * key. Also finds the translations of messages that stay, which `KEEP` cannot recognize.
 */
export function planCatalogs(
  catalogs: Readonly<Record<string, Catalog>>,
  hash: (message: Message) => string,
) {
  const brand = makeBrander("client");
  const keys = new Map<string, string>();
  const keep = new Set<string>();
  for (const [key, message] of Object.entries(catalogs.en ?? {})) {
    const texts = textsOf(message);
    if (!texts.some((text) => /\bT3 /.test(text))) continue;
    if (texts.every((text) => brand(text) === text)) {
      for (const catalog of Object.values(catalogs)) {
        for (const text of textsOf(catalog[key])) if (text.includes("T3 Code")) keep.add(text);
      }
    } else if (hash(message) === key) keys.set(key, hash(mapTexts(message, brand)));
  }
  return { keys, keep: [...keep] };
}

export function renameKeys(text: string, keys: ReadonlyMap<string, string>) {
  return text.replace(/(["'`]?)\b([0-9a-f]{16})\b\1/g, (match, quote: string, key: string) => {
    const next = keys.get(key);
    // An unquoted key is a property name, and the new one can start with a digit.
    return next === undefined ? match : quote ? `${quote}${next}${quote}` : `"${next}"`;
  });
}

function messageHasher(root: string) {
  const gt = NodeFS.realpathSync(
    NodePath.join(root, "apps/desktop/node_modules/gt-i18n/package.json"),
  );
  const { hashSource }: { hashSource: (input: { source: Message; dataFormat: string }) => string } =
    NodeModule.createRequire(gt)("generaltranslation/id");
  return (source: Message) => hashSource({ source, dataFormat: "MESSAGE_TREE" });
}

export function readCatalogs(root: string, app: "web" | "desktop"): Record<string, Catalog> {
  const dir = NodePath.join(root, `apps/${app}/src/i18n/translations`);
  return Object.fromEntries(
    NodeFS.readdirSync(dir).map((file) => [
      NodePath.basename(file, ".json"),
      JSON.parse(NodeFS.readFileSync(NodePath.join(dir, file), "utf8")) as Catalog,
    ]),
  );
}

export const planApp = (root: string, app: "web" | "desktop") =>
  planCatalogs(readCatalogs(root, app), messageHasher(root));

const BRANDED_FILE = /\.(?:[cm]?js|html|json|webmanifest)$/;

/** Renames everything in the built server, web client and desktop shell; returns changed files. */
export function brandOutput(root: string, options: { readonly check: boolean }): string[] {
  const web = planApp(root, "web");
  const desktop = planApp(root, "desktop");
  const outputs = [
    { dir: "apps/server/dist", target: "server", plan: { keys: new Map(), keep: [] } },
    { dir: "apps/server/dist/client", target: "client", plan: web },
    { dir: "apps/desktop/dist-electron", target: "client", plan: desktop },
  ] as const;
  const changed: string[] = [];
  for (const { dir, target, plan } of outputs) {
    const brand = makeBrander(target, plan.keep);
    const base = NodePath.join(root, dir);
    for (const file of NodeFS.readdirSync(base, { recursive: true, encoding: "utf8" })) {
      const path = file.replaceAll("\\", "/");
      if (!BRANDED_FILE.test(path) || /licen[cs]e/i.test(path)) continue;
      if (dir === "apps/server/dist" && path.startsWith("client/")) continue;
      const full = NodePath.join(base, file);
      const text = NodeFS.readFileSync(full, "utf8");
      const next = renameKeys(brand(text), plan.keys);
      if (next === text) continue;
      changed.push(`${dir}/${path}`);
      if (!options.check) NodeFS.writeFileSync(full, next);
    }
  }
  return changed;
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const changed = brandOutput(NodePath.resolve(import.meta.dirname, ".."), { check });
  if (check && changed.length > 0) {
    console.error(`The built app still says "T3 Code" in:\n  ${changed.join("\n  ")}`);
    process.exit(1);
  }
  console.log(check ? `The built app says ${NAME}.` : `Named ${changed.length} files ${NAME}.`);
}
