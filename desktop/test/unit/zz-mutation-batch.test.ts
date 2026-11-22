// TEMPORARY review harness (L-010, CS-09) for bot/board-adjust: one run, one connection. The related tests once with no mutant (the
// baseline: a failure voids the batch), the whole Web suite once (information), the tests-first commit's tests against the old product
// code, then each mutant in turn (patch, npm run build, related tests with --bail, restore). Removed again before the merge.
// (The tree check after the old-code run skips untracked files: the Web/node_modules link made above is one; run 20261122-170542 stopped there.)
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const DESKTOP = ["notes-board", "compact-chrome-settings", "quick-settings-rows", "payload", "core-split-characterization", "chat-spacing", "settings-slots-dom",
  "m7-surfaces-2x", "settings-redesign-core", "compact-chat"].map((f) => `test/unit/${f}.test.ts`).concat(["builtin-plugins/botling.component-studio/test/web.test.ts"]);
const WEB = ["notes-board", "chat-css-split", "tokens", "markdown-cards", "history-paging", "history-window", "patch", "flicker", "chat", "subagent", "decorations",
  "media-keep", "link-menu", "subagent-speed"].map((f) => `test/${f}.test.ts`);
const WEB_CONFIG = resolve("../Web/vitest.config.ts");

const M = "../Web/src/main.ts", CS = "../Web/src/chat-style.ts", MS = "../Web/src/messages.ts", NB = "../Web/src/chat/07-notes-board.css", PM = "../Web/src/chat/01-page-and-messages.css";
const PL = "src/renderer/payload.ts", CF = "src/renderer/chat-frame/ChatFrame.tsx", ST = "src/core/settings.ts", VS = "src/contract/views-settings.ts", SS = "src/renderer/SidebarSettings.tsx";
/** [name, file, from, to, "W": Web and desktop tests | "D": desktop tests only] */
const MUTANTS: Array<[string, string, string, string, "W" | "D"]> = [
  ["M1 key ignores the board flag (same object)", M, "const key = same && entry!.board === board ? entry!.key", "const key = same ? entry!.key", "W"],
  ["M2 key without the board part", M, 'board ? "board" : null]);', "null]);", "W"],
  ["M3 board flag on every role", M, 'const board = this.board && message.role === "bot" && !state.subagent;', "const board = this.board && !state.subagent;", "W"],
  ["M4 board flag in a subagent view", M, 'const board = this.board && message.role === "bot" && !state.subagent;', 'const board = this.board && message.role === "bot";', "W"],
  ["M5 turn classes in Bubble", M, "markTurns(this.list, this.board && !state.subagent);", "markTurns(this.list, !state.subagent);", "W"],
  ["M6 turn classes in a subagent view", M, "markTurns(this.list, this.board && !state.subagent);", "markTurns(this.list, this.board);", "W"],
  ["M7 remarkSoon runs in Bubble", M, "if (!this.board || this.markFrame !== null) return;", "if (this.markFrame !== null) return;", "W"],
  ["M8 queued remark ignores the style", M, "markTurns(this.list, this.board && !this.last?.subagent);", "markTurns(this.list, !this.last?.subagent);", "W"],
  ["M9 no remark on resize", M, "      this.remarkSoon();\n", "", "W"],
  ["M10 style result dropped", M, "this.board = applyChatStyle(document.body, state.chatStyle);", "applyChatStyle(document.body, state.chatStyle);", "W"],
  ["M11 render without the style", M, "messageElement(message, state.components, state.botID, this.board)", "messageElement(message, state.components, state.botID)", "W"],
  ["M12 place kept by a row without id", M, "return !!(row as HTMLElement).dataset.id && rect.height > 0 && rect.bottom > box.top", "return rect.height > 0 && rect.bottom > box.top", "W"],
  ["M13 anchor on a zero-height row", M, "      return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;\n    });\n    this.readingAnchor", "      return rect.bottom > box.top && rect.top < box.bottom;\n    });\n    this.readingAnchor", "W"],
  ["M14 any truthy style is board", CS, 'return value === "board" ? "board" : "bubble";', 'return value ? "board" : "bubble";', "W"],
  ["M15 body class never taken off", CS, 'body.classList.toggle("chat-board", board);', 'body.classList.add("chat-board");', "W"],
  ["M16 byline in Bubble", MS, 'if (board && message.role === "bot") addByline(row, message);', 'if (message.role === "bot") addByline(row, message);', "W"],
  ["M17 byline on every role", MS, 'if (board && message.role === "bot") addByline(row, message);', "if (board) addByline(row, message);", "W"],
  ["M18 board width rule gone", NB, "body.chat-board { --chat-max: 1100px; }", "", "W"],
  ["M19 Bubble column 1100px", PM, "--chat-max: 640px;", "--chat-max: 1100px;", "W"],
  ["M20 a board rule leaks into Bubble", NB, "body.chat-board .row.note > .avatar { display: none; }", ".row.note > .avatar { display: none; }", "W"],
  ["M21 board-last padding with reserve", NB, "body.chat-board #messages > .in-board.board-last { padding-bottom: var(--board-pad);", "body.chat-board #messages > .in-board.board-last { padding-bottom: calc(var(--board-pad) + 90px);", "W"],
  ["M22 state always carries the style", PL, '...(chatStyle === "board" ? { chatStyle } : {}),', "...({ chatStyle }),", "D"],
  ["M23 any pref is board", PL, '?.chatStyle === "board" ? "board" : "bubble";', '?.chatStyle ? "board" : "bubble";', "D"],
  ["M24 user line gets the face again", PL, 'message.role === "notice" ? faceOf(null) : null,', 'message.role === "notice" ? faceOf(null) : message.role === "user" ? face : null,', "D"],
  ["M25 frame drops the pref", CF, "chatStyle: chatStyleSetting(current.settings), ", "", "D"],
  ["M26 view ignores the stored style", ST, 'chatStyle: oneOf(["bubble", "board"] as const, raw.chatStyle) ?? "bubble",', 'chatStyle: "bubble" as const,', "D"],
  ["M27 save drops a chosen board", ST, 'if (next.chatStyle !== "board") delete next.chatStyle;', "delete next.chatStyle;", "D"],
  ["M28 save keeps a leftover flat", ST, '  if (next.chatStyle !== "board") delete next.chatStyle;\n', "", "D"],
  ["M29 bubble stored instead of cleared", ST, 'case "chatStyle": set("chatStyle", change.value === "bubble" ? null : change.value); break;', 'case "chatStyle": set("chatStyle", change.value); break;', "D"],
  ["M30 wire takes any style", VS, 'z.strictObject({ key: z.literal("chatStyle"), value: z.enum(["bubble", "board"]) }),', 'z.strictObject({ key: z.literal("chatStyle"), value: z.string() }),', "D"],
  ["M31 quick row ignores the saved style", SS, 'value={shown?.chatStyle ?? "bubble"}', 'value={"bubble"}', "D"],
  ["M32 tooltip on every select", SS, "title={current.icon ? current.label : undefined}", "title={current.label}", "D"],
  ["M33 icon never shown", SS, "{current.icon\n          ?", "{false\n          ?", "D"],
  ["M34 board option without its icon", SS, '{ value: "board", label: words.board, icon: "grid" }', '{ value: "board", label: words.board }', "D"],
];

const summary = (text: string) => text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 10).join("\n");
const runDesktop = (files = DESKTOP, bail = true) => {
  const out = spawnSync("npx", ["vitest", "run", ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const runWeb = (files: string[] = WEB, bail = true) => {
  const out = spawnSync("npx", ["vitest", "run", "--root", "../Web", "--config", WEB_CONFIG, ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const build = () => execFileSync("npm", ["run", "build"], { encoding: "utf8", stdio: "pipe" });

describe("mutation batch", () => {
  it("baseline, old code, then each mutant", () => {
    if (!existsSync("../Web/node_modules")) symlinkSync("../desktop/node_modules", "../Web/node_modules");
    build();
    const baseD = runDesktop(DESKTOP, false);
    const baseW = runWeb(WEB, false);
    console.log(`MUTATION baseline desktop: ${baseD.code === 0 ? "PASS" : "FAIL"}\n${baseD.tail}`);
    console.log(`MUTATION baseline web: ${baseW.code === 0 ? "PASS" : "FAIL"}\n${baseW.tail}`);
    expect(baseD.code, "desktop baseline fails: the batch is void").toBe(0);
    expect(baseW.code, "web baseline fails: the batch is void").toBe(0);
    const allWeb = runWeb([], false);
    console.log(`MUTATION whole Web suite (information): ${allWeb.code === 0 ? "PASS" : "FAIL"}\n${allWeb.tail}`);

    // The tests-first commit's tests (dee91a2bf) against the old product code (its source is main b5243b2b5's): they should fail there.
    try {
      execFileSync("git", ["checkout", "dee91a2bf", "--", "Web", "desktop/src", "desktop/test"], { cwd: "..", stdio: "pipe" });
      rmSync("../Web/src/chat-style.ts", { force: true });
      build();
      for (const file of ["test/unit/notes-board.test.ts", "test/unit/compact-chrome-settings.test.ts", "test/unit/quick-settings-rows.test.ts", "test/unit/payload.test.ts",
        "test/unit/core-split-characterization.test.ts", "test/unit/chat-spacing.test.ts"]) {
        const result = runDesktop([file], false);
        console.log(`MUTATION old-code ${file}: ${result.code === 0 ? "PASSES (not red)" : "fails (red)"}\n${result.tail}`);
      }
      for (const file of ["test/notes-board.test.ts", "test/tokens.test.ts"]) {
        const result = runWeb([file], false);
        console.log(`MUTATION old-code Web/${file}: ${result.code === 0 ? "PASSES (not red)" : "fails (red)"}\n${result.tail}`);
      }
    } finally {
      execFileSync("git", ["checkout", "HEAD", "--", "Web", "desktop/src", "desktop/test"], { cwd: "..", stdio: "pipe" });
    }
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "Web", "desktop/src", "desktop/test"], { cwd: "..", encoding: "utf8" }).trim();
    console.log(`MUTATION tree after old-code run: ${dirty ? `DIRTY\n${dirty}` : "clean"}`);
    expect(dirty).toBe("");

    const survived: string[] = [];
    const notApplied: string[] = [];
    for (const [name, file, from, to, scope] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      if (!original.includes(from)) { notApplied.push(name); console.log(`MUTATION ${name}: NOT APPLIED`); continue; }
      try {
        writeFileSync(file, original.replace(from, to));
        build();
        let result = runDesktop();
        if (result.code === 0 && scope === "W") result = runWeb();
        console.log(`MUTATION ${name}: ${result.code === 0 ? "SURVIVED" : "killed"}${result.code === 0 ? "" : ` | ${result.tail.split("\n").find((l) => /FAIL/.test(l)) ?? ""}`}`);
        if (result.code === 0) survived.push(name);
      } finally {
        writeFileSync(file, original);
      }
    }
    build();
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
  }, 3_400_000);
});
