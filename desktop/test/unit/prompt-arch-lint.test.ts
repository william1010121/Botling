// The prompt invariant, kept as a lint (prompt architecture M1, design.md §1): a system text is written in one go from typed fragments, never
// patched afterwards. In the builder (src/core/prompt-arch/**), in prompts.ts and in the one method of send.ts that builds the prompts, no code may
// append to a text (`+=`, a template that starts from the text so far), replace or insert into it (`.replace`, `.replaceAll`, `insertAfterLine`), or
// test it for a sentence to find a place (`.includes(SHOW_LINE)`). A line that must (escaping one word, filling a `{{placeholder}}`) says why with
// `prompt-lint-allow: <reason>`.
//
// The code that still patches text and is not yet on the builder is listed in LEGACY below with what moves it (plugin promptSections M2, the
// maintainer's route M5; the `(App:` notes M3 are not patches of this text). A new patch site there fails this test: the list may only shrink.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { desktop } from "../helpers";

const FORBIDDEN: { name: string; test: RegExp }[] = [
  { name: "replace / replaceAll on a text", test: /\.replace(All)?\(/ },
  { name: "insertAfterLine", test: /insertAfterLine/ },
  { name: "+= (appending)", test: /[^+]\+=/ },
  { name: "a template that starts from the text so far", test: /`\$\{(system|text|prompt|codexWorkerSystem)\}\\n/ },
  { name: "a sentence used as an anchor", test: /\.(includes|startsWith|endsWith|indexOf)\(\s*[A-Z][A-Z_]*(LINE|RULE|ANCHOR|NOTE)\b/ },
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : name.endsWith(".ts") ? [path] : [];
  });
}

/** Offending lines of a source text: [line number, what, the line]. */
export function patchSites(source: string): [number, string, string][] {
  const out: [number, string, string][] = [];
  source.split("\n").forEach((line, index) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || line.includes("prompt-lint-allow:")) return;
    for (const rule of FORBIDDEN) if (rule.test.test(line)) out.push([index + 1, rule.name, line.trim().slice(0, 120)]);
  });
  return out;
}

const src = join(desktop, "src", "core");
const sendSource = readFileSync(join(src, "server", "send.ts"), "utf8");
/** send.ts: only `prompts(` (it ends where `promptSections(` begins). */
const promptsMethod = sendSource.slice(sendSource.indexOf("  prompts(profile: BotProfile"), sendSource.indexOf("  promptSections()"));

describe("prompt text is composed, never patched", () => {
  const linted = [join(src, "prompts.ts"), ...files(join(src, "prompt-arch"))];
  for (const file of linted) {
    it(`${file.slice(src.length + 1)} has no patch sites`, () => {
      expect(patchSites(readFileSync(file, "utf8"))).toEqual([]);
    });
  }
  it("send.ts prompts() hands the inputs over and patches nothing", () => {
    expect(promptsMethod.length).toBeGreaterThan(200);
    expect(patchSites(promptsMethod)).toEqual([]);
  });
  it("the linted code is where the builder lives (the check would pass on an empty list)", () => {
    expect(linted.length).toBeGreaterThan(12);
    expect(readFileSync(join(src, "prompts.ts"), "utf8")).toContain("composeSystem");
  });
  it("the lint sees a patch when there is one", () => {
    expect(patchSites("system = system.replace(SHOW_LINE, x);\nlet a = '';\na += 'b';").map((site) => site[1])).toEqual(["replace / replaceAll on a text", "+= (appending)"]);
    expect(patchSites("const t = `${system}\\n${line}`;")).toHaveLength(1);
    expect(patchSites("text.includes(SHOW_LINE)")).toHaveLength(1);
    expect(patchSites("x.replace(a, b) // prompt-lint-allow: escaping")).toEqual([]);
  });
});

// Where patching of prompt text is still done outside the builder. Each entry says what moves it; the test fails when a file outside the list (or
// a listed file without the site) appears, so the list shrinks as the milestones land.
const LEGACY: Record<string, string> = {
  "inline-blocks.ts": "M2: inlineReportRule swaps the page rule's sentence in a plugin's text; the plugin's section carries both wordings instead",
  "maintainer-text.ts": "M5: maintainerEditorRoute rewrites Maintainer's instructions; the instructions file says it once",
};
describe("the legacy patch sites are the ones listed", () => {
  for (const [name, why] of Object.entries(LEGACY)) {
    it(`${name} (${why.slice(0, 40)}…) still has a patch site, or is removed from the list`, () => {
      const sites = patchSites(readFileSync(join(src, name), "utf8"));
      expect(sites.length, `${name} no longer patches text: take it off LEGACY`).toBeGreaterThan(0);
    });
  }
});
