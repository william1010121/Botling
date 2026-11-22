// TEMPORARY review harness (L-010, CS-09) for bot/board-summary: one run, one connection. The related tests once with no mutant (the
// baseline: a failure voids the batch), the Web/test files this change touches (they are not in this vitest's include: run with Web's own
// config, reported, not part of the verdicts), then each mutant in turn (patch, npm run build, related tests with --bail, restore): the
// cheapest files first, the rest only when the mutant is still alive. Removed again before the merge.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";

const FIRST = [
  "test/unit/board-summary.test.ts",
  "builtin-plugins/botling.catchup/test/board-summary.test.ts",
  "builtin-plugins/botling.catchup/test/board-host.test.ts",
];
const RELATED = [
  ...FIRST,
  "builtin-plugins/botling.catchup/test/host.test.ts",
  "builtin-plugins/botling.catchup/test/core.test.ts",
  "builtin-plugins/botling.catchup/test/catchup.test.ts",
  "builtin-plugins/botling.catchup/test/group.test.ts",
  "builtin-plugins/botling.catchup/test/flicker.test.ts",
  "builtin-plugins/botling.catchup/test/fold.test.ts",
  "builtin-plugins/botling.catchup/test/no-jump.test.ts",
  "builtin-plugins/botling.catchup/test/shelf-view.test.ts",
  "builtin-plugins/botling.catchup/test/shelf.test.ts",
  "builtin-plugins/botling.catchup/test/compact.test.ts",
  "builtin-plugins/botling.catchup/test/full-components.test.ts",
  "builtin-plugins/botling.catchup/test/viewer.test.ts",
  "builtin-plugins/botling.catchup/test/decision-sync-viewer.test.ts",
  "builtin-plugins/botling.catchup/test/web-component.test.ts",
  "test/unit/notes-board.test.ts",
  "test/unit/compact-chat.test.ts",
  "test/unit/subagent-rendering.test.ts",
  "test/unit/settings-dropdowns.test.ts",
  "test/unit/plugin-kernel-goldens.test.ts",
];
const WEB = [
  "test/chat-css-split.test.ts", "test/tokens.test.ts", "test/decorations.test.ts", "test/notes-board.test.ts",
  "test/history-paging.test.ts", "test/history-window.test.ts", "test/i18n.test.ts", "test/chat.test.ts",
];

const DEC = "../Web/src/decorations.ts";
const BS = "../Web/src/board-summary.ts";
const TU = "../Web/src/turns.ts";
const RO = "../Web/src/rows.ts";
const MA = "../Web/src/main.ts";
const GR = "builtin-plugins/botling.catchup/src/group.ts";
const CA = "builtin-plugins/botling.catchup/src/catchup.ts";
const HO = "builtin-plugins/botling.catchup/src/host.ts";
const CS = "src/renderer/chat-summaries.tsx";

const BC_GUARD = 'if (!this.options.boardStyle?.() || !last || last.id !== messageId || last.role !== "user") return;';
const RESTORE_IF = "if (replyCount(source) && isLongBoard(source, threshold) && this.options.cache.get(rangeKey(source, language))) this.beginInterval";

/** [name, file, from, to] */
const MUTANTS: Array<[string, string, string, string]> = [
  ["D1 asked without rows", DEC, 'const summary = rows.length && chatStyleOf', 'const summary = chatStyleOf'],
  ["D2 asked in the Bubble style", DEC, 'chatStyleOf(state.chatStyle) === "board" && !state.subagent && renderer.boardSummary', '!state.subagent && renderer.boardSummary'],
  ["D3 asked in a subagent view", DEC, '=== "board" && !state.subagent && renderer.boardSummary', '=== "board" && renderer.boardSummary'],
  ["D4 always fold a summarized board", DEC, ': mode === "summary");', ': true);'],
  ["D5 never hide the summary", DEC, 'const hide = summary === undefined ? false : mode !== "summary";', 'const hide = false;'],
  ["D6 hid not remembered", DEC, 'placed.element.hidden = hide; placed.hid = hide;', 'placed.element.hidden = hide;'],
  ["D7 every board is the newest", DEC, 'return last >= 0 && !state.messages.slice(last + 1).some((message) => message.role === "user");', 'return last >= 0;'],
  ["D8 newest ignored", DEC, 'boardMode(id, inNewestBoard(decoration.fold ?? [], state))', 'boardMode(id, false)'],
  ["D9 reveal keeps the summary", DEC, 'if (placed.element.dataset.boardMode) setBoardMode(id, "original"); else placed.revealed.add(message);', 'placed.revealed.add(message);'],
  ["D10 reveal does not re-sort", DEC, '    if (placed.element.dataset.boardMode) placed.element.dispatchEvent(new CustomEvent(BOARD_MODE_EVENT, { bubbles: true }));', ''],
  ["D11 marks not cleared", DEC, '} else if (dataset.boardMode !== undefined) { delete dataset.boardMode; delete dataset.boardKey; }', '}'],
  ["B1 no cap on choices", BS, '  while (chosen.size > LIMIT) chosen.delete(chosen.keys().next().value as string);', ''],
  ["B2 a choice made again stays old", BS, '  chosen.delete(key);\n  chosen.set(key, mode);', '  chosen.set(key, mode);'],
  ["B3 press with no key", BS, '  if (!key) return;\n', ''],
  ["B4 tab never hidden", BS, '  if (element.hidden !== empty) element.hidden = empty;', ''],
  ["B5 one icon for both", BS, 'button.replaceChildren(icon(doc, mode === "summary"));', 'button.replaceChildren(icon(doc, true));'],
  ["B6 one label for both", BS, 'const label = t(mode === "summary" ? "board.showFull" : "board.showSummary");', 'const label = t("board.showFull");'],
  ["B7 press always original", BS, 'setBoardMode(key, button.dataset.mode === "summary" ? "original" : "summary");', 'setBoardMode(key, "original");'],
  ["B8 press tells nobody", BS, '  tab.dispatchEvent(new CustomEvent(BOARD_MODE_EVENT, { bubbles: true }));', ''],
  ["B9 default newest summary", BS, 'newest ? "original" : "summary"', '"summary"'],
  ["T1 tab hidden never", TU, 'marker, unit.every(isHidden));', 'marker, false);'],
  ["T2 unwrap keeps tabs", TU, '    if (isTab(child)) child.remove();\n    else if (isBoard(child))', '    if (isBoard(child))'],
  ["T3 WeakMap keeps stale tab", TU, '    } else tabs.delete(board);', '    }'],
  ["T4 tab not placed", TU, '      wanted.push(tab);\n', ''],
  ["R1 firstRow meets tab", RO, '    if (isTab(node)) continue;\n    if (!isBoard(node)) return node as HTMLElement;\n    const found = firstRow(node);', '    if (!isBoard(node)) return node as HTMLElement;\n    const found = firstRow(node);'],
  ["R2 lastRow meets tab", RO, '    if (isTab(node)) continue;\n    if (!isBoard(node)) return node as HTMLElement;\n    const found = lastRow(node);', '    if (!isBoard(node)) return node as HTMLElement;\n    const found = lastRow(node);'],
  ["R3 step meets tab", RO, '      if (isTab(node)) continue;\n', ''],
  ["M1 page does not hear the switch", MA, 'this.list.addEventListener(BOARD_MODE_EVENT, () => {', 'this.list.addEventListener("ccb-board-mode-x", () => {'],
  ["M2 press does not re-sort boards", MA, '      this.plugins.decorations.redraw();\n      groupBoards(this.list, this.board && !this.last?.subagent);', '      this.plugins.decorations.redraw();'],
  ["M3 press does not redraw decorations", MA, '      this.plugins.decorations.redraw();\n      groupBoards(', '      groupBoards('],
  ["M4 press does not follow", MA, '      this.boardFollow.update();\n    });\n    this.historyMore.type', '    });\n    this.historyMore.type'],
  ["G1 unread card is a board summary", GR, 'return view.kind === "interval" ? boardStyle(state) && boardReady(view) : undefined;', 'return boardStyle(state) && boardReady(view);'],
  ["G2 empty bullets ready", GR, 'view.state === "ready" && view.bullets.length > 0', 'view.state === "ready"'],
  ["G3 any state ready", GR, 'view.state === "ready" && view.bullets.length > 0', 'view.bullets.length > 0'],
  ["G4 tell on every state", GR, 'if (told !== board) {', 'if (true) {'],
  ["G5 failed call not retried", GR, '.catch(() => { told = null; })', '.catch(() => {})'],
  ["G6 not-ready draws the card", GR, 'board ? (boardReady(view) ? boardHTML(view, links, source) : "") : headHTML', 'board && boardReady(view) ? boardHTML(view, links, source) : headHTML'],
  ["G7 shelf kept in board", GR, 'if (board) this.shelf.clear(); else this.shelf.update(view, context);', 'this.shelf.update(view, context);'],
  ["G8 style not in draw key", GR, 'state.lang, state.avatar, board]);', 'state.lang, state.avatar]);'],
  ["G9 subagent view tells bubble", GR, 'const board = chatStyleOf(context.state.chatStyle) === "board";', 'const board = boardStyle(context.state);'],
  ["G10 unread group draws board block", GR, 'const board = this.interval && boardStyle(state);', 'const board = boardStyle(state);'],
  ["G11 no board head class", GR, '    this.head.classList.toggle("catchup-board-head", board);\n', ''],
  ["G12 boardStyle ignores subagent", GR, 'chatStyleOf(state.chatStyle) === "board" && !state.subagent;', 'chatStyleOf(state.chatStyle) === "board";'],
  ["C1 threshold strict", CA, 'if (replyCount(source) >= threshold) return true;', 'if (replyCount(source) > threshold) return true;'],
  ["C2 words strict", CA, 'return characters >= BOARD_TEXT_LIMIT;', 'return characters > BOARD_TEXT_LIMIT;'],
  ["C3 tool text counts", CA, 'for (const reply of source) if (isSummaryReply(reply)) characters += reply.text.length;', 'for (const reply of source) characters += reply.text.length;'],
  ["C4 boardClosed in Bubble", CA, BC_GUARD, BC_GUARD.replace("!this.options.boardStyle?.() || ", "")],
  ["C5 boardClosed any id", CA, BC_GUARD, BC_GUARD.replace(" || last.id !== messageId", "")],
  ["C6 boardClosed any role", CA, BC_GUARD, BC_GUARD.replace(' || last.role !== "user"', "")],
  ["C7 boardClosed first line", CA, '    if (!chat.records.slice(0, -1).some((m) => m.role === "user")) return;\n    const source = foldable(intervalMessages(chat.records));\n    if (isLongBoard', '    const source = foldable(intervalMessages(chat.records));\n    if (isLongBoard'],
  ["C8 restore in Bubble", CA, '  restoreBoards(chat: CatchUpChat) {\n    if (!this.options.boardStyle?.()) return;', '  restoreBoards(chat: CatchUpChat) {'],
  ["C9 restore no reply count", CA, RESTORE_IF, RESTORE_IF.replace("replyCount(source) && ", "")],
  ["C10 restore short boards", CA, RESTORE_IF, RESTORE_IF.replace(" && isLongBoard(source, threshold)", "")],
  ["C11 restore unlimited", CA, '.slice(-RESTORE_LIMIT)', ''],
  ["C12 restore backfills", CA, RESTORE_IF, RESTORE_IF.replace(" && this.options.cache.get(rangeKey(source, language))", "")],
  ["C13 unread on by default", CA, 'catchUpEnabled: get(SETTING.unread) === true,', 'catchUpEnabled: get(SETTING.unread) !== false,'],
  ["C14 open board restored", CA, 'for (let i = 0; i + 1 < users.length; i++)', 'for (let i = 0; i < users.length; i++)'],
  ["H1 posted gate ignores board", HO, 'if (role !== "user" || !(settings().intervalSummaryEnabled || boardStyle)) return;', 'if (role !== "user" || !settings().intervalSummaryEnabled) return;'],
  ["H2 chatRead no restore", HO, '    if (boardStyle) void read(botId).then((data) => catchUps.restoreBoards(catchUpChat(data, through)), () => {});\n', ''],
  ["H3 chatRead restore ungated", HO, '    if (boardStyle) void read(botId).then(', '    void read(botId).then('],
  ["H4 style truthy", HO, 'boardStyle = board === true;', 'boardStyle = !!board;'],
  ["H5 style no restore", HO, '      try { catchUps.restoreBoards(catchUpChat(await read(botId))); } catch { /* the bot went away */ }', ''],
  ["H6 posted no boardClosed", HO, '      catchUps.boardClosed(chat, id);\n', ''],
  ["H7 host always board", HO, 'boardStyle: () => boardStyle,', 'boardStyle: () => true,'],
  ["S1 settings toggle on by default", CS, 'checked={value("unread") === true}', 'checked={value("unread") !== false}'],
];

const summary = (text: string) => text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 12).join("\n");
const run = (files: string[], bail = true, cwd = ".") => {
  const out = spawnSync("npx", ["vitest", "run", ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const build = () => execFileSync("npm", ["run", "build"], { encoding: "utf8", stdio: "pipe" });
const judge = () => {
  for (const [stage, files] of [["first", FIRST], ["related", RELATED]] as const) {
    const result = run([...files]);
    if (result.code !== 0) return { killed: true, by: `${stage}: ${result.tail.split("\n").find((line) => /FAIL|×/.test(line)) ?? result.tail.split("\n")[0]}` };
  }
  return { killed: false, by: "" };
};
const count = (text: string, part: string) => text.split(part).length - 1;

describe("mutation batch", () => {
  it("baseline, Web tests, then each mutant", () => {
    if (!existsSync("../Web/node_modules")) symlinkSync("../desktop/node_modules", "../Web/node_modules");
    build();
    const base = run(RELATED, false);
    console.log(`MUTATION baseline: ${base.code === 0 ? "PASS" : "FAIL"}\n${base.tail}`);
    expect(base.code, "baseline fails: the batch is void").toBe(0);

    const web = spawnSync("npx", ["vitest", "run", ...WEB, "--reporter=verbose"], { cwd: "../Web", encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const webFailed = `${web.stdout}`.split("\n").filter((line) => /^\s*(×|✗)|FAIL/.test(line)).map((line) => line.trim()).slice(0, 30).join("\n");
    console.log(`MUTATION web tests (Web config): ${web.status === 0 ? "PASS" : "FAIL"}\n${summary(`${web.stdout}\n${web.stderr}`)}\n${webFailed}`);

    const survived: string[] = [];
    const notApplied: string[] = [];
    for (const [name, file, from, to] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      if (count(original, from) !== 1) { notApplied.push(name); console.log(`MUTATION ${name}: NOT APPLIED (${count(original, from)} matches)`); continue; }
      try {
        writeFileSync(file, original.replace(from, to));
        build();
        const verdict = judge();
        console.log(`MUTATION ${name}: ${verdict.killed ? "killed" : "SURVIVED"}${verdict.killed ? ` | ${verdict.by}` : ""}`);
        if (!verdict.killed) survived.push(name);
      } finally {
        writeFileSync(file, original);
      }
    }
    build();
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "Web", "desktop/src", "desktop/builtin-plugins"], { cwd: "..", encoding: "utf8" }).trim();
    console.log(`MUTATION tree after the batch: ${dirty ? `DIRTY\n${dirty}` : "clean"}`);
    console.log(`MUTATION summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}`);
    expect(notApplied).toEqual([]);
    expect(dirty).toBe("");
  }, 7_000_000);
});
