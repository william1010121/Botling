import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { appNote } from "./prompt-arch/notes";
import { ContractError } from "../contract";

const command = /^\s*\/chart(?=\s|$)/;
const ids = Array.from({ length: 102 }, (_, i) => `a${String(i + 1).padStart(3, "0")}`);
const variants = new Map([
  ["a013", ["chat-compact"]], ["a022", ["chat-compact", "kit"]], ["a023", ["donut"]],
  ["a024", ["report-compact"]], ["a041", ["chat-compact"]], ["a043", ["raw"]],
  ["a049", ["chat-compact"]], ["a057", ["expanded"]], ["a060", ["atlas"]],
  ["a074", ["chat-compact"]], ["a093", ["chat-compact"]], ["a100", ["chat-compact"]],
  ["a102", ["atlas", "binary"]],
]);
const htmlSamples = ["a103", "a104", "a105", "a106"];
const catalogue = ["references", "index.md"];
const files = new Map<string, string[]>([
  ["catalogue:index", catalogue],
  ["lessons:chart", ["LESSONS.md"]],
  // The drawing methods of the composer's polished and slides switches (also asked for in words).
  ["method:polished", ["references", "polished.md"]],
  ["method:slides", ["references", "slides.md"]],
]);
for (const id of ids) {
  files.set(`recipe:${id}`, ["references", `${id}.md`]);
  files.set(`fixture:${id}`, ["assets", "fixtures", `${id}.json`]);
  for (const variant of variants.get(id) ?? []) {
    files.set(`fixture:${id}:${variant}`, ["assets", "fixtures", `${id}-${variant}.json`]);
  }
}
for (const id of htmlSamples) {
  files.set(`recipe:${id}`, ["references", `${id}.md`]);
  files.set(`fixture:${id}`, ["assets", "fixtures", `${id}.html`]);
}
for (const id of ["a043", "a046", "a053", "a058", "a075", "a088", "a092", "a093", "a096"]) {
  files.set(`recipe:${id}:geometry`, ["references", "matrix-geometry.md"]);
}

export const isChartRequest = (text: string): boolean => command.test(text);

/** Created only by CoreSend for a user request. The bound reader accepts catalog selectors, never paths. */
export interface ChartResources {
  readonly has: (selection: string) => boolean;
  readonly read: (selection: string) => string;
}

export type ChartTurn = ChartResources | "index";
export type ChartKind = "index" | "recipe";
export const isChartKind = (value: unknown): value is ChartKind => value === "index" || value === "recipe";

export function chartRequest(root: string | undefined, original: string, words: string): { note: string; chart: ChartTurn } {
  const request = command.test(words) ? words : original;
  return chartForKind(root, request.replace(command, "").trim() ? "recipe" : "index");
}

/** Rebuilds the index and local reader from application resources, including for a restored turn. */
export function chartForKind(root: string | undefined, kind: ChartKind): { note: string; chart: ChartTurn } {
  const available = "The bundled chart skill is missing or unreadable.";
  if (!root) throw new ContractError("not_found", available);
  const bare = kind === "index";
  let folder: string, index: string, catalogueText = "";
  try {
    // The build's resource directory is the anchor. Every component below it must be a real entry.
    const anchor = realpathSync.native(dirname(dirname(root)));
    folder = join(anchor, "common-skills", "bundled", "chart");
    index = readBundledFile(join(folder, "SKILL.md"));
    if (!index.trim()) throw new Error(available);
    if (bare) catalogueText = readBundledFile(join(folder, ...catalogue));
  } catch {
    throw new ContractError("not_found", available);
  }
  const instruction = bare
    ? "List the chart types from this index in chat. Keep the groups and IDs."
    : [
      "Design the chart freely as the skill below describes.",
      "Only when the user names a chart type or ID, or an unusual encoding is needed, look up the recipe index and read",
      `that recipe and its sample under the mounted application skill ${JSON.stringify(folder)}.`,
      "Resolve the index and recipe links against that skill. Follow an engine-specific chart reading instruction if supplied.",
    ].join(" ");
  const note = `${appNote(`Bundled chart skill. ${instruction}`)}\n\n${index}`;
  if (bare) return { note: `${note}\n\n${catalogueText}`, chart: "index" };
  return {
    note,
    chart: { has: (selection) => files.has(selection), read(selection) {
      const file = files.get(selection);
      if (!file) throw new Error("Unknown chart recipe or fixture.");
      return readBundledFile(join(folder, ...file));
    } },
  };
}

function readBundledFile(path: string): string {
  const missing = "The bundled chart resource is missing or unreadable.";
  try {
    if (realpathSync.native(path) !== path) throw new Error(missing);
    const entry = lstatSync(path, { bigint: true });
    if (!entry.isFile() || entry.size > 30_000n) throw new Error(missing);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const actual = fstatSync(fd, { bigint: true });
      if (!actual.isFile() || actual.dev !== entry.dev || actual.ino !== entry.ino ||
          actual.size > 30_000n || realpathSync.native(path) !== path) throw new Error(missing);
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(missing);
  }
}

/** Scoped selectors the engine's chart reader accepts for this turn. */
export function chartMcpNote(tool: string, key: string, prefix: string): string {
  return appNote([
    `To read chart skill files, use the Botling MCP tool ${tool} with ${key} set to "${prefix}recipe:<ID>" for a recipe or "${prefix}fixture:<ID>" for its HTML or JSON example.`,
    `Other readable selectors: the recipe catalogue "${prefix}catalogue:index", the chart lessons "${
      prefix}lessons:chart", and the polished and slides drawing methods "${prefix}method:polished" (references/polished.md) and "${prefix}method:slides" (references/slides.md).`,
    'If the recipe points to a different <ID>-<variant>.json, append ":<variant>" to the fixture selector.',
    'If it links to matrix-geometry.md, append ":geometry" to the recipe selector.',
  ].join(" "));
}
