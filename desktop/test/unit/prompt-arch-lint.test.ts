// The prompt invariant, kept as a lint (prompt architecture M1, design.md §1): a system text is written in one go from typed fragments, never
// patched afterwards. In the builder (src/core/prompt-arch/**), in prompts.ts and in the one method of send.ts that builds the prompts, no code may
// append to a text (`+=`, a template that starts from the text so far), replace or insert into it (`.replace`, `.replaceAll`, `insertAfterLine`), or
// test it for a sentence to find a place (`.includes(SHOW_LINE)`). A line that must (escaping one word, filling a `{{placeholder}}`) says why with
// `prompt-lint-allow: <reason>`.
//
// The code that still patches text and is not yet on the builder is listed in LEGACY below with what moves it (plugin promptSections M2, the
// maintainer's route M5). A new patch site there fails this test: the list may only shrink.
//
// The app's notes (`(App: …)`, family N, M3) are written only in src/core/prompt-arch/notes.ts: an `(App:` literal anywhere else in core is a hard
// error (the last describe below), so every note has one builder, one kind and one place to read it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { desktop } from "../helpers";

const FORBIDDEN: { name: string; test: RegExp }[] = [
  { name: "replace / replaceAll on a text", test: /\.replace(All)?\(/ },
  { name: "insertAfterLine", test: /insertAfterLine/ },
  { name: "+= (appending)", test: /[^+]\+=/ },
  { name: "x = x + … (appending)", test: /\b([A-Za-z_$][\w$]*)\s*=\s*\1\s*\+(?!\+)/ },
  { name: "split/join (a replace by another name)", test: /\.split\([^)]*\)\s*\.join\(/ },
  { name: ".concat( on a text", test: /\.concat\(/ },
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
    expect(patchSites("system = system + \"\\n\" + line;")).toHaveLength(1);
    expect(patchSites("const t = text.split(OLD).join(NEW);")).toHaveLength(1);
    expect(patchSites("const t = system.concat(line);")).toHaveLength(1);
    expect(patchSites("i = i + 1 === 2; const n = a + b; x++;")).toHaveLength(1);
  });
  // Each `prompt-lint-allow:` is a reviewed exception; a new one fails here until it is reviewed and counted.
  it("the allowed exceptions are the reviewed ones", () => {
    const allows = Object.fromEntries(linted.map((file) => [file.slice(src.length + 1), readFileSync(file, "utf8").split("\n").filter((line) => line.includes("prompt-lint-allow:")).length]).filter(([, n]) => n));
    expect(allows).toEqual({ "prompts.ts": 3, "prompt-arch/words.ts": 4 });
  });
});

// Where patching of prompt text is still done outside the builder. Each entry says what moves it; the test fails when a listed file no longer has
// a site (take it off), so the list shrinks as the milestones land. The broad rules above see a `.replace` anywhere, so outside the builder they
// would flag every string edit in core; a new patch site outside the builder is caught by the narrow forms (by the text's own name), NARROW above.
const LEGACY: Record<string, string> = {
  "inline-blocks.ts": "M2: inlineReportRule swaps the page rule's sentence in a plugin's text; the plugin's section carries both wordings instead",
  "maintainer-text.ts": "M5: maintainerEditorRoute rewrites Maintainer's instructions; the instructions file says it once",
};
// Across all of core and the built-in plugins, the narrow forms of patching a system text (by its own name, an anchor line, a launch-time
// template that glues words onto a finished text). Only the files below may have one, each with what moves it.
const NARROW: RegExp[] = [
  /insertAfterLine|\b(MAIN_)?RESULTS_ANCHOR\b/,
  /\b(system|prompt|instructions|codexWorkerSystem|developerInstructions|appendSystemPrompt|systemPrompt|workerInstructions)\s*\+=/,
  /\b(system|prompt|instructions|codexWorkerSystem|developerInstructions|systemPrompt|workerInstructions)\.replace(All)?\(/,
  /\b(system|prompt|instructions|codexWorkerSystem|developerInstructions|systemPrompt|workerInstructions)\s*=\s*\1\s*\+/,
  /\b(systemPrompt|developerInstructions|appendSystemPrompt)\s*:\s*`\$\{/,
];
const NARROW_LEGACY: Record<string, string> = {
  "src/core/maintainer-text.ts": "M5: maintainerEditorRoute rewrites Maintainer's instructions",
  "src/core/agent/agy-workers.ts": "M6: the Antigravity worker's policy is glued onto its instructions at launch",
  "src/core/agent/codex-thread.ts": "M6: the Codex worker's monitor hand-back and spec note are glued onto its instructions at launch",
};
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "out") return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.(ts|tsx|js|mjs)$/.test(name) ? [path] : [];
  });
}
describe("no other file in core or a built-in plugin patches a system text", () => {
  it("the narrow patch forms appear only in the listed legacy files", () => {
    const plugins = join(desktop, "builtin-plugins");
    const roots = [src, ...readdirSync(plugins).map((name) => join(plugins, name, "src")).filter((dir) => { try { return statSync(dir).isDirectory(); } catch { return false; } })];
    const hits = new Set<string>();
    for (const file of roots.flatMap(sources)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        if (NARROW.some((rule) => rule.test(line))) hits.add(file.slice(desktop.length + 1));
      }
    }
    expect([...hits].sort()).toEqual(Object.keys(NARROW_LEGACY).sort());
  });
  it("the narrow forms see a patch when there is one", () => {
    for (const line of ["system += x;", "prompt = prompt + x;", "instructions.replace(A, B)", "insertAfterLine(t, a, b)", "{ systemPrompt: `${a}\\n${b}` }"]) expect(NARROW.some((rule) => rule.test(line)), line).toBe(true);
    expect(NARROW.some((rule) => rule.test("const systemPrompt = composeSystem(ctx).text;"))).toBe(false);
  });
});

describe("the legacy patch sites are the ones listed", () => {
  for (const [name, why] of Object.entries(LEGACY)) {
    it(`${name} (${why.slice(0, 40)}…) still has a patch site, or is removed from the list`, () => {
      const sites = patchSites(readFileSync(join(src, name), "utf8"));
      expect(sites.length, `${name} no longer patches text: take it off LEGACY`).toBeGreaterThan(0);
    });
  }
});

// A note the app writes into a user turn is made by a builder in prompt-arch/notes.ts (design.md §2.3). A literal that starts one anywhere else in
// core is a hard error: add a builder to notes.ts (and its kind to NOTE_KINDS) and call it. Comments may quote a note. Plugins and src/remote are
// outside this rule for now.
const NOTES_FILE = "prompt-arch/notes.ts";
/** Lines of a source text that carry an `(App:` / `(App)` literal or use a lead constant, outside comments: [line number, the line]. */
export function noteLiterals(source: string): [number, string][] {
  const out: [number, string][] = [];
  source.split("\n").forEach((line, index) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || line.includes("prompt-lint-allow:")) return;
    if (/\(App[:)]/.test(line) || (LEAD_USE.test(line) && !LEAD_REEXPORT.test(line))) out.push([index + 1, line.trim().slice(0, 120)]);
  });
  return out;
}
// A note built from a lead constant (`${APP_LEAD}…`, `${WAKE_LEAD}…`, the call-in leads) is the same literal in disguise: it is a builder in notes.ts too.
// The one use outside it is prompts.ts handing the wake and tidy leads on (the tests and a bot's instructions quote them).
const LEAD_USE = /\b(APP_LEAD|WAKE_LEAD|TIDY_LEAD|\w*CALLED_IN_LEAD)\b/;
const LEAD_REEXPORT = /^\s*export \{[^}]*\} from "\.\/prompt-arch\/notes";/;
describe("an (App: note is written only in prompt-arch/notes.ts", () => {
  const core = files(src);
  it("no other file in core has an (App: literal or builds a note from a lead constant", () => {
    expect(core.length).toBeGreaterThan(100);
    const hits = Object.fromEntries(core.filter((file) => file.slice(src.length + 1) !== NOTES_FILE).map((file) => [file.slice(src.length + 1), noteLiterals(readFileSync(file, "utf8"))] as const).filter(([, sites]) => sites.length));
    expect(hits).toEqual({});
  });
  it("notes.ts is where they are (the check would pass if every note were deleted)", () => {
    expect(noteLiterals(readFileSync(join(src, NOTES_FILE), "utf8")).length).toBeGreaterThan(100);
  });
  it("the lint sees a literal when there is one, and not a comment", () => {
    expect(noteLiterals('const a = "(App: hello)";')).toHaveLength(1);
    expect(noteLiterals("const a = `(App) The user agreed`;")).toHaveLength(1);
    expect(noteLiterals("  // (App: quoted in a comment)\n  * (App: so is this)\nconst a = 1;")).toEqual([]);
    expect(noteLiterals('const a = "(Apple)";')).toEqual([]);
    // A lead constant is the literal in disguise.
    expect(noteLiterals("const a = `${APP_LEAD}Maintainer did it`;")).toHaveLength(1);
    expect(noteLiterals("return `${WAKE_LEAD} Read it.)`;")).toHaveLength(1);
    expect(noteLiterals("const a = TIDY_LEAD + x;")).toHaveLength(1);
    expect(noteLiterals("return `${BOT_CALLED_IN_LEAD}${host}`;")).toHaveLength(1);
    expect(noteLiterals('export { APP_LEAD, TIDY_LEAD, WAKE_LEAD } from "./prompt-arch/notes";')).toEqual([]);
  });
});
