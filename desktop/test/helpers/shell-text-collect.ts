// Every word the shell's seven *-text.ts files show, collected into plain JSON: strings as they are, each function called with fixed
// samples (numbers where the words count, strings where they name something; a sample with `{n}` and `$&` in it, which a careless fill
// would change), in every language the shell can be in plus the ones it falls back from. Used by shell-text.test.ts against a golden made
// from the files as they were before their words moved into the one dictionary (Web/src/locales).
import { approvalWords } from "../../src/renderer/approval-text";
import { botSettingsWords } from "../../src/renderer/bot-settings-text";
import { chromeWords } from "../../src/renderer/chrome-text";
import { discussWords } from "../../src/renderer/discuss-text";
import { externalMcpWords } from "../../src/renderer/external-mcp-text";
import { skillsWords } from "../../src/renderer/skills-text";
import { workerLimitWords } from "../../src/renderer/worker-limit-text";

export const LANGS = ["en", "zh-Hant", null, "fr"] as const;

const NUMBERS: Record<string, number[][]> = {
  running: [[0], [1], [2]], unread: [[0], [1], [7]],
  pendingBody: [[0, 0], [1, 0], [0, 2], [3, 4]], toast: [[0, 0, 0], [1, 0, 1], [0, 2, 1], [3, 1, 2]],
  botCount: [[1, 5], [0, 0]], count: [[3, 3], [2, 5], [0, 0]],
};
const TEXTS: Record<number, string[][]> = {
  0: [[]],
  1: [["Alpha"], ["a {n} $& b {name}"]],
  2: [["Alpha", "Beta"], ["x {y}", "$1 $&"], ["Claude", "Workers’ model"]],
  3: [["A", "B", "C"]],
};

export function collect(words: unknown): unknown {
  if (typeof words === "function") {
    const name = (words as { name: string }).name;
    const sets = NUMBERS[name] ?? TEXTS[words.length] ?? [[]];
    return sets.map((args) => {
      try { return [args, (words as (...a: unknown[]) => unknown)(...args)]; } catch (error) { return [args, `throws ${(error as Error).name}`]; }
    });
  }
  if (words && typeof words === "object") return Object.fromEntries(Object.entries(words).map(([key, value]) => [key, collect(value)]));
  return words;
}

/** Function names are lost when a word is an arrow stored under a key, so give the collector the key. */
function named(words: unknown, key = ""): unknown {
  if (typeof words === "function") return Object.defineProperty(words, "name", { value: key });
  if (words && typeof words === "object") for (const [k, v] of Object.entries(words)) named(v, k);
  return words;
}

export function shellTextOutputs(): Record<string, Record<string, unknown>> {
  const files: Record<string, (lang: string | null) => unknown> = {
    approval: approvalWords, botSettings: botSettingsWords, chrome: chromeWords, discuss: discussWords,
    externalMcp: externalMcpWords, skills: skillsWords, workerLimit: workerLimitWords,
  };
  return Object.fromEntries(Object.entries(files).map(([file, words]) => [file, Object.fromEntries(LANGS.map((lang) => [String(lang), collect(named(words(lang)))]))]));
}
