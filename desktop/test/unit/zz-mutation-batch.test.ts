// TEMPORARY review harness (L-010): one run, one connection. Baseline of the related tests, then each mutant in turn
// (patch, npm run build, related tests with --bail, restore). Removed again before the merge.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const FILES = ["switch-snapshot", "switch-snapshot-core", "switch-snapshot-rows", "main-v3-adapter", "store", "server-session-frames", "fe-link", "components-core", "core-watch", "server-summary-rows", "sub-bots", "agent-move-server", "mobile/web-bridge"].map((f) => (f.includes("/") ? f : `test/unit/${f}.test.ts`));
const V = "src/contract/views.ts", AG = "src/core/server/agents.ts", BO = "src/core/server/bots.ts", SA = "src/core/subagents.ts", CM = "src/core/server/commands.ts";
const AE = "src/main-v3/adapter-entries.ts", RA = "src/main-v3/renderer-adapter.ts", ST = "src/renderer/store.ts", FR = "src/protocol/frame.ts";
const MUTANTS: Array<[string, string, string, string]> = [
  ["M1 preview 200 -> 1000", V, "SUBAGENT_ROW_PROMPT_CHARS = 200", "SUBAGENT_ROW_PROMPT_CHARS = 1_000"],
  ["M2 movedInRows whole prompt", AG, "prompt: rowPromptPreview(row?.prompt ?? record.summary.prompt),", "prompt: (row?.prompt ?? record.summary.prompt).slice(0, 1_000),"],
  ["M3 subBotRows whole job", BO, 'prompt: rowPromptPreview(profile.job ?? ""),', 'prompt: (profile.job ?? "").slice(0, 1_000),'],
  ["M4 SubagentBook.rows whole prompt", SA, "prompt: rowPromptPreview(subagent.prompt),", "prompt: subagent.prompt.slice(0, 1_000),"],
  ["M5 core: any haveComponents is unchanged", CM, "const unchanged = haveComponents === componentsStamp;", "const unchanged = haveComponents !== undefined;"],
  ["M6 core: stamp without the epoch", CM, "const componentsStamp = `${this.epoch}:${this.components.library.stamp}`;", "const componentsStamp = `${this.components.library.stamp}`;"],
  ["M7 core: templates always sent", CM, "components: unchanged ? {} : this.componentInfos(),", "components: this.componentInfos(),"],
  ["M8 core: no componentsUnchanged flag", CM, "...(unchanged ? { componentsUnchanged: true as const } : {}),", "...{},"],
  ["M9 adapter: event keeps the stamp", AE, "{ this.componentsStamp = null; this.componentEvents += 1; }", "{ this.componentEvents += 1; }"],
  ["M10 adapter: event not counted", AE, "{ this.componentsStamp = null; this.componentEvents += 1; }", "{ this.componentsStamp = null; }"],
  ["M11 adapter: never asks with a version", RA, "const held = this.base && this.componentsStamp ? this.componentsStamp : null;", "const held = null as string | null;"],
  ["M12 adapter: renderer always unchanged", RA, "if (haveComponents === this.componentsStamp) {", "if (haveComponents !== undefined) {"],
  ["M13 adapter: unchanged answer empties base", RA, "const components = componentsUnchanged && this.base ? this.base.components : rest.components;", "const components = rest.components;"],
  ["M14 store: event keeps the stamp", ST, 'if (envelope.event.type === "components.updated") this.componentsStamp = null;', ""],
  ["M15 store: no second ask", ST, "if (unchanged && !trusted) this.again = true;", ""],
  ["M16 store: unchanged shows the answer", ST, "components: unchanged ? this.view.components : snapshot.components ?? {},", "components: snapshot.components ?? {},"],
  ["M17 store: untrusted stamp kept", ST, "this.componentsStamp = unchanged && !trusted ? null : snapshot.componentsStamp ?? null;", "this.componentsStamp = snapshot.componentsStamp ?? null;"],
  ["M18 frame: no measure in bytes", FR, "const fits = text.length * 3 <= FRAME_LIMIT || (text.length <= FRAME_LIMIT && encoder.encode(text).length <= FRAME_LIMIT);", "const fits = text.length * 3 <= FRAME_LIMIT;"],
  ["M19 frame: always measure wrongly", FR, "const fits = text.length * 3 <= FRAME_LIMIT || (text.length <= FRAME_LIMIT && encoder.encode(text).length <= FRAME_LIMIT);", "const fits = text.length <= FRAME_LIMIT;"],
  ["M20 frame: no binary-type guard", FR, 'if (type === "content.chunk" || type === "fetch.chunk") return { ok: false, reason: "malformed", detail: `a ${type} is a binary frame (encodeChunkFrame)` };\n  const checked', "const checked"],
  ["M21 frame: stringify not caught", FR, 'try { text = JSON.stringify(checked.message); } catch (error) { return { ok: false, reason: "malformed", detail: String(error) }; }\n  // A UTF-16', "text = JSON.stringify(checked.message);\n  // A UTF-16"],
  ["M22 frame: no part limit", FR, "if (n > RES_PARTS_MAX) return", "if (false as boolean) return"],
];

const run = (): { code: number; tail: string } => {
  const out = spawnSync("npx", ["vitest", "run", ...FILES, "--bail", "1", "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const text = `${out.stdout}\n${out.stderr}`;
  return { code: out.status ?? 1, tail: text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 8).join("\n") };
};
const build = () => execFileSync("npm", ["run", "build"], { encoding: "utf8", stdio: "pipe" });

describe("mutation batch", () => {
  it("baseline, then each mutant", () => {
    build();
    const base = run();
    console.log(`MUTATION baseline: ${base.code === 0 ? "PASS" : "FAIL"}\n${base.tail}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);
    // The new tests against the old product code (7423a2db1): they must fail there.
    try {
      execFileSync("git", ["checkout", "7423a2db1", "--", "desktop/src"], { cwd: "..", stdio: "pipe" });
      build();
      const old = spawnSync("npx", ["vitest", "run", "test/unit/switch-snapshot.test.ts", "test/unit/switch-snapshot-core.test.ts", "test/unit/switch-snapshot-rows.test.ts", "test/unit/main-v3-adapter.test.ts", "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      const lines = `${old.stdout}\n${old.stderr}`.split("\n").filter((line) => /^ *(Test Files|Tests) /.test(line) || /FAIL /.test(line));
      console.log(`MUTATION old-code run (exit ${old.status}):\n${[...new Set(lines)].slice(0, 30).join("\n")}`);
    } finally {
      execFileSync("git", ["checkout", "HEAD", "--", "desktop/src"], { cwd: "..", stdio: "pipe" });
    }
    build();
    const survived: string[] = [];
    const notApplied: string[] = [];
    for (const [name, file, from, to] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      if (!original.includes(from)) { notApplied.push(name); console.log(`MUTATION ${name}: NOT APPLIED`); continue; }
      try {
        writeFileSync(file, original.replace(from, to));
        build();
        const result = run();
        console.log(`MUTATION ${name}: ${result.code === 0 ? "SURVIVED" : "killed"}${result.code === 0 ? "" : ` | ${result.tail.split("\n").find((l) => /FAIL/.test(l)) ?? ""}`}`);
        if (result.code === 0) survived.push(name);
      } finally {
        writeFileSync(file, original);
      }
    }
    build();
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
  }, 3_000_000);
});
