// TEMPORARY review harness (L-010, CS-09) for bot/board-adjust (the board container): one run, one connection. The related tests once with no
// mutant (the baseline: a failure voids the batch), the whole Web suite once (information), the new tests against the old product code
// (e9918a8b9), then each mutant in turn (patch, npm run build, related tests with --bail, restore): the cheapest test files first, the rest only
// when the mutant is still alive. Removed again before the merge. (The tree check skips untracked files: the Web/node_modules link made below is one.)
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const DESKTOP_FIRST = ["test/unit/notes-board.test.ts"];
const DESKTOP = ["notes-board", "compact-chrome-settings", "quick-settings-rows", "payload", "core-split-characterization", "chat-spacing", "settings-slots-dom",
  "m7-surfaces-2x", "settings-redesign-core", "compact-chat", "long-reply", "card-layout", "subagent-rendering", "worker-waiting-view", "seen-heads"].map((f) => `test/unit/${f}.test.ts`)
  .concat(["builtin-plugins/botling.component-studio/test/web.test.ts", "builtin-plugins/botling.pin-area/test/ui.test.ts", "builtin-plugins/botling.pin-area/test/web.test.ts",
    "builtin-plugins/botling.chat-extras/test/fold.test.ts", "builtin-plugins/botling.catchup/test/group.test.ts", "builtin-plugins/botling.catchup/test/flicker.test.ts"]);
const WEB_FIRST = ["test/notes-board.test.ts"];
const WEB = ["notes-board", "chat-css-split", "tokens", "markdown-cards", "history-paging", "history-window", "patch", "flicker", "chat", "subagent", "decorations",
  "media-keep", "link-menu", "subagent-speed", "call-in-status", "worker-waiting", "concurrent-runs", "subagent-placement"].map((f) => `test/${f}.test.ts`);
const WEB_CONFIG = resolve("../Web/vitest.config.ts");

/** [name, file, from, to, "W": Web and desktop tests | "D": desktop tests only] */
const MUTANTS: Array<[string, string, string, string, "W" | "D"]> = [
  ["M1 redraw loop walks siblings, not rows", "../Web/src/main.ts", "let expected: Element | null = previous ? nextRow(previous) : firstRow(this.list);", "let expected: Element | null = previous ? previous.nextElementSibling : this.list.firstElementChild;", "W"],
  ["M2 boards made in Bubble", "../Web/src/main.ts", "groupBoards(this.list, this.board && !state.subagent);", "groupBoards(this.list, !state.subagent);", "W"],
  ["M3 boards made in a subagent view", "../Web/src/main.ts", "groupBoards(this.list, this.board && !state.subagent);", "groupBoards(this.list, this.board);", "W"],
  ["M4 queued regroup ignores the style", "../Web/src/main.ts", "groupBoards(this.list, this.board && !this.last?.subagent);", "groupBoards(this.list, !this.last?.subagent);", "W"],
  ["M5 regroup queued in Bubble", "../Web/src/main.ts", "if (!this.board || this.markFrame !== null) return;", "if (this.markFrame !== null) return;", "W"],
  ["M6 no regroup on resize", "../Web/src/main.ts", "      this.remarkSoon();\n", "", "W"],
  ["M7 newest board not followed after a state", "../Web/src/main.ts", "    this.boardFollow.update();\n    // Something you just sent", "    // Something you just sent", "W"],
  ["M8 newest board not followed after a regroup", "../Web/src/main.ts", "      this.boardFollow.update();\n    });", "    });", "W"],
  ["M9 a board takes no wheel", "../Web/src/main.ts", "      if (boardTakesWheel(event)) return;\n", "", "W"],
  ["M10 live rows always put again", "../Web/src/main.ts", "if (!row.isConnected || prevRow(row) !== before) {", "if (true) {", "W"],
  ["M11 live rows placed after the last live row", "../Web/src/main.ts", "    while (before && live.includes(before)) before = prevRow(before);\n", "", "W"],
  ["M12 place found by an id on the unit itself", "../Web/src/main.ts", "return !!unitId(unit as HTMLElement) && rect.height > 0", "return !!(unit as HTMLElement).dataset.id && rect.height > 0", "W"],
  ["M13 place restored by an id on the unit itself", "../Web/src/main.ts", "find((unit) => unitId(unit as HTMLElement) === place.messageID)", "find((unit) => (unit as HTMLElement).dataset.id === place.messageID)", "W"],
  ["M14 place saved without the unit's id", "../Web/src/main.ts", "messageID: unitId(element)!", "messageID: element.dataset.id!", "W"],
  ["M15 key ignores the board flag (same object)", "../Web/src/main.ts", "const key = same && entry!.board === board ? entry!.key", "const key = same ? entry!.key", "W"],
  ["M16 key without the board part", "../Web/src/main.ts", "board ? \"board\" : null]);", "null]);", "W"],
  ["M17 board flag on every role", "../Web/src/main.ts", "const board = this.board && message.role === \"bot\" && !state.subagent;", "const board = this.board && !state.subagent;", "W"],
  ["M18 board flag in a subagent view", "../Web/src/main.ts", "const board = this.board && message.role === \"bot\" && !state.subagent;", "const board = this.board && message.role === \"bot\";", "W"],
  ["M19 style result dropped", "../Web/src/main.ts", "this.board = applyChatStyle(document.body, state.chatStyle);", "applyChatStyle(document.body, state.chatStyle);", "W"],
  ["M20 render without the style", "../Web/src/main.ts", "messageElement(message, state.components, state.botID, this.board)", "messageElement(message, state.components, state.botID)", "W"],
  ["T1 a stamped line of yours is not a head", "../Web/src/turns.ts", ": element.classList.contains(\"stamped\") && !!element.querySelector(\":scope > .row.user\");", ": false;", "W"],
  ["T2 a hidden attribute counts as shown", "../Web/src/turns.ts", "element.hidden || element.style.display", "element.style.display", "W"],
  ["T3 a display none counts as shown", "../Web/src/turns.ts", "element.style.display === \"none\" || ", "", "W"],
  ["T4 a folded row counts as shown", "../Web/src/turns.ts", " || element.classList.contains(\"decoration-folded\");", ";", "W"],
  ["T5 Bubble keeps its boards", "../Web/src/turns.ts", "if (!on) { unwrap(list); return; }", "if (!on) return;", "W"],
  ["T6 the smaller part keeps the board", "../Web/src/turns.ts", "held.sort((a, b) => b.count - a.count);", "", "W"],
  ["T7 rows always appended into their board", "../Web/src/turns.ts", "if (at === row) at = at.nextElementSibling;\n      else board.insertBefore(row, at);", "board.append(row);", "W"],
  ["T8 a line of yours stays in the board", "../Web/src/turns.ts", "    else list.insertBefore(unit, at);\n  }\n  for", "    else { /* left */ }\n  }\n  for", "W"],
  ["T9 emptied wrappers stay", "../Web/src/turns.ts", "for (const child of [...list.children]) if (!keep.has(child)) child.remove();", "", "W"],
  ["T10 board-empty never set", "../Web/src/turns.ts", "board.classList.toggle(\"board-empty\", rows.every(isHidden))", "board.classList.toggle(\"board-empty\", false)", "W"],
  ["T11 board-empty when any row is hidden", "../Web/src/turns.ts", "board.classList.toggle(\"board-empty\", rows.every(isHidden))", "board.classList.toggle(\"board-empty\", rows.some(isHidden))", "W"],
  ["R1 the walk does not leave a board", "../Web/src/rows.ts", "    const parent = at.parentElement;\n    if (!parent || !isBoard(parent)) return null;\n    at = parent;\n", "    return null;\n", "W"],
  ["R2 an empty board is a row", "../Web/src/rows.ts", "    const found = firstRow(node);\n    if (found) return found;\n  }\n  return null;\n}\n\n/** The last row", "    return node as HTMLElement;\n  }\n  return null;\n}\n\n/** The last row", "W"],
  ["R3 the unit is the row", "../Web/src/rows.ts", "if (node.parentElement === list) return node as HTMLElement;", "if (node.parentElement === list) return element as HTMLElement;", "W"],
  ["R4 a board has no id", "../Web/src/rows.ts", "?? unit.querySelector<HTMLElement>(\".row[data-id]\")?.dataset.id ?? null", "?? null", "W"],
  ["B1 slack 10px", "../Web/src/board-follow.ts", "const slack = 80;", "const slack = 10;", "W"],
  ["B2 at the bottom means exactly 0", "../Web/src/board-follow.ts", "const atBottom = 4;", "const atBottom = 0;", "W"],
  ["B3 any far scroll stops the follow", "../Web/src/board-follow.ts", "else if (top < found.top && left >= slack) found.stuck = false;", "else if (left >= slack) found.stuck = false;", "W"],
  ["B4 an older board is followed too", "../Web/src/board-follow.ts", "return isBoard(last) ? last : null;", "return isBoard(last) ? last : [...this.list.children].filter(isBoard).at(-1) ?? null;", "W"],
  ["B5 wheel directions swapped", "../Web/src/board-follow.ts", "return event.deltaY < 0 ? board.scrollTop > 0 : event.deltaY > 0 && distance(board) > 1;", "return event.deltaY > 0 ? board.scrollTop > 0 : event.deltaY < 0 && distance(board) > 1;", "W"],
  ["B6 a board with no room takes the wheel", "../Web/src/board-follow.ts", "if (!isBoard(board) || board.scrollHeight <= board.clientHeight) return false;", "if (!isBoard(board)) return false;", "W"],
  ["B7 scroll heard without capture", "../Web/src/board-follow.ts", "{ capture: true, passive: true }", "{ passive: true }", "W"],
  ["B8 follows to the top", "../Web/src/board-follow.ts", "    board.scrollTop = board.scrollHeight;\n", "    board.scrollTop = 0;\n", "W"],
  ["DE1 decoration before a row looked for among siblings", "../Web/src/decorations.ts", "if (prevRow(rows[0]) !== element) rows[0].before(element);", "if (rows[0].previousElementSibling !== element) rows[0].before(element);", "W"],
  ["DE2 decoration after a row looked for among siblings", "../Web/src/decorations.ts", "if (nextRow(anchor) !== element) anchor.after(element);", "if (anchor.nextElementSibling !== element) anchor.after(element);", "W"],
  ["SP1 speed looked for among the list's children", "../Web/src/subagent-speed.ts", "for (let node = lastRow(root); node && !row; node = prevRow(node)) {", "for (let node = root.lastElementChild; node && !row; node = node.previousElementSibling) {", "W"],
  ["U1 pin-area: a board is not blank space", "builtin-plugins/botling.pin-area/src/ui.ts", "#messages .board, ", "", "D"],
  ["C1 no height cap", "../Web/src/chat/07-notes-board.css", "max-height: var(--board-max); ", "", "D"],
  ["C2 the board does not scroll", "../Web/src/chat/07-notes-board.css", "overflow-y: auto;", "overflow-y: visible;", "D"],
  ["C3 the board rule leaks into Bubble", "../Web/src/chat/07-notes-board.css", "body.chat-board #messages > .board {\n  display: flex;", "#messages > .board {\n  display: flex;", "D"],
  ["C4 an empty board takes room", "../Web/src/chat/07-notes-board.css", "body.chat-board #messages > .board.board-empty { display: none; }", "", "D"],
  ["C5 rows squeezed by the cap", "../Web/src/chat/07-notes-board.css", "body.chat-board #messages > .board > * { flex: none; }", "", "D"],
  ["C6 room under the board", "../Web/src/chat/07-notes-board.css", "padding: var(--board-pad); background: var(--side);", "padding: var(--board-pad) var(--board-pad) calc(var(--board-pad) + 90px); background: var(--side);", "D"],
  ["C7 the cap is another number", "../Web/src/chat/07-notes-board.css", "--board-max: min(70vh, 640px);", "--board-max: min(70vh, 900px);", "D"],
  ["C8 no flash over the note", "../Web/src/chat/07-notes-board.css", ".row.note.flash > :is(", ".row.note.flashed > :is(", "D"],
  ["C9 toolbar offset by the board's padding", "../Web/src/chat/07-notes-board.css", "top: var(--chat-overlay-inset); right: var(--chat-overlay-inset);", "top: calc(var(--board-pad) + var(--chat-overlay-inset)); right: var(--chat-overlay-inset);", "D"],
  ["C10 a board rule leaks into Bubble (the avatar)", "../Web/src/chat/07-notes-board.css", "body.chat-board .row.note > .avatar { display: none; }", ".row.note > .avatar { display: none; }", "D"],
  ["C11 board width rule gone", "../Web/src/chat/07-notes-board.css", "body.chat-board { --chat-max: 1100px; }", "", "D"],
  ["C12 Bubble column 1100px", "../Web/src/chat/01-page-and-messages.css", "--chat-max: 640px;", "--chat-max: 1100px;", "D"],
  ["S1 any truthy style is board", "../Web/src/chat-style.ts", "return value === \"board\" ? \"board\" : \"bubble\";", "return value ? \"board\" : \"bubble\";", "W"],
  ["S2 body class never taken off", "../Web/src/chat-style.ts", "body.classList.toggle(\"chat-board\", board);", "body.classList.add(\"chat-board\");", "W"],
  ["S3 byline in Bubble", "../Web/src/messages.ts", "if (board && message.role === \"bot\") addByline(row, message);", "if (message.role === \"bot\") addByline(row, message);", "W"],
  ["S4 byline on every role", "../Web/src/messages.ts", "if (board && message.role === \"bot\") addByline(row, message);", "if (board) addByline(row, message);", "W"],
  ["P1 state always carries the style", "src/renderer/payload.ts", "...(chatStyle === \"board\" ? { chatStyle } : {}),", "...({ chatStyle }),", "D"],
  ["P2 any pref is board", "src/renderer/payload.ts", "?.chatStyle === \"board\" ? \"board\" : \"bubble\";", "?.chatStyle ? \"board\" : \"bubble\";", "D"],
  ["P3 user line gets the face again", "src/renderer/payload.ts", "message.role === \"notice\" ? faceOf(null) : null,", "message.role === \"notice\" ? faceOf(null) : message.role === \"user\" ? face : null,", "D"],
  ["P4 frame drops the pref", "src/renderer/chat-frame/ChatFrame.tsx", "chatStyle: chatStyleSetting(current.settings), ", "", "D"],
  ["P5 view ignores the stored style", "src/core/settings.ts", "chatStyle: oneOf([\"bubble\", \"board\"] as const, raw.chatStyle) ?? \"bubble\",", "chatStyle: \"bubble\" as const,", "D"],
  ["P6 save drops a chosen board", "src/core/settings.ts", "if (next.chatStyle !== \"board\") delete next.chatStyle;", "delete next.chatStyle;", "D"],
  ["P7 save keeps a leftover flat", "src/core/settings.ts", "  if (next.chatStyle !== \"board\") delete next.chatStyle;\n", "", "D"],
  ["P8 bubble stored instead of cleared", "src/core/settings.ts", "case \"chatStyle\": set(\"chatStyle\", change.value === \"bubble\" ? null : change.value); break;", "case \"chatStyle\": set(\"chatStyle\", change.value); break;", "D"],
  ["P9 wire takes any style", "src/contract/views-settings.ts", "z.strictObject({ key: z.literal(\"chatStyle\"), value: z.enum([\"bubble\", \"board\"]) }),", "z.strictObject({ key: z.literal(\"chatStyle\"), value: z.string() }),", "D"],
  ["P10 quick row ignores the saved style", "src/renderer/SidebarSettings.tsx", "value={shown?.chatStyle ?? \"bubble\"}", "value={\"bubble\"}", "D"],
  ["P11 tooltip on every select", "src/renderer/SidebarSettings.tsx", "title={current.icon ? current.label : undefined}", "title={current.label}", "D"],
  ["P12 icon never shown", "src/renderer/SidebarSettings.tsx", "{current.icon\n          ?", "{false\n          ?", "D"],
  ["P13 board option without its icon", "src/renderer/SidebarSettings.tsx", "{ value: \"board\", label: words.board, icon: \"grid\" }", "{ value: \"board\", label: words.board }", "D"],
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
/** The cheapest files first; the first failure is the verdict. */
const judge = (scope: "W" | "D") => {
  const stages: Array<[string, () => { code: number; tail: string }]> = [["desktop notes-board", () => runDesktop(DESKTOP_FIRST)]];
  if (scope === "W") stages.push(["Web notes-board", () => runWeb(WEB_FIRST)]);
  stages.push(["desktop related", () => runDesktop()]);
  if (scope === "W") stages.push(["Web related", () => runWeb()]);
  for (const [stage, run] of stages) {
    const result = run();
    if (result.code !== 0) return { killed: true, by: `${stage}: ${result.tail.split("\n").find((line) => /FAIL/.test(line)) ?? ""}` };
  }
  return { killed: false, by: "" };
};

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

    // The new tests against the product code of e9918a8b9 (flat list, turn classes): they should fail there.
    const PRODUCT = ["Web/src", "desktop/src", "desktop/builtin-plugins/botling.pin-area/src"];
    try {
      execFileSync("git", ["checkout", "e9918a8b9", "--", ...PRODUCT], { cwd: "..", stdio: "pipe" });
      rmSync("../Web/src/rows.ts", { force: true });
      rmSync("../Web/src/board-follow.ts", { force: true });
      build();
      for (const file of ["test/unit/notes-board.test.ts", "test/unit/chat-spacing.test.ts", "builtin-plugins/botling.pin-area/test/ui.test.ts"]) {
        const result = runDesktop([file], false);
        console.log(`MUTATION old-code ${file}: ${result.code === 0 ? "PASSES (not red)" : "fails (red)"}\n${result.tail}`);
      }
      for (const file of ["test/notes-board.test.ts", "test/tokens.test.ts", "test/chat-css-split.test.ts"]) {
        const result = runWeb([file], false);
        console.log(`MUTATION old-code Web/${file}: ${result.code === 0 ? "PASSES (not red)" : "fails (red)"}\n${result.tail}`);
      }
    } finally {
      execFileSync("git", ["checkout", "HEAD", "--", ...PRODUCT], { cwd: "..", stdio: "pipe" });
    }
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "Web", "desktop/src", "desktop/test", "desktop/builtin-plugins"], { cwd: "..", encoding: "utf8" }).trim();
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
        const verdict = judge(scope);
        console.log(`MUTATION ${name}: ${verdict.killed ? "killed" : "SURVIVED"}${verdict.killed ? ` | ${verdict.by}` : ""}`);
        if (!verdict.killed) survived.push(name);
      } finally {
        writeFileSync(file, original);
      }
    }
    build();
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
  }, 7_000_000);
});
