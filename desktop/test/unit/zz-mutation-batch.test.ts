// TEMPORARY mutation batch (L-010, CS-09) of the implementing worker for bot/board-manual-summary (stale summary, second button; the review's 57 mutants adapted + new ones): one run, one connection. The related tests once with no mutant (the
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
  "test/unit/agy-subagent-header.test.ts",
  "test/unit/engine-avatar.test.ts",
  "test/unit/subagent-view-media.test.ts",
  "test/unit/worker-waiting-view.test.ts",
];
const WEB = [
  "test/chat-css-split.test.ts", "test/tokens.test.ts", "test/decorations.test.ts", "test/notes-board.test.ts",
  "test/history-paging.test.ts", "test/history-window.test.ts", "test/i18n.test.ts", "test/chat.test.ts",
];

const DEC = "../Web/src/decorations.ts";
const BS = "../Web/src/board-summary.ts";
const TU = "../Web/src/turns.ts";
const MA = "../Web/src/main.ts";
const GR = "builtin-plugins/botling.catchup/src/group.ts";
const CA = "builtin-plugins/botling.catchup/src/catchup.ts";
const CSS = "../Web/src/chat/07-notes-board.css";

/** [name, file, from, to] */
const MUTANTS: Array<[string, string, string, string]> = [
  ["B1 double press asks twice", BS, '  if (asking.has(head)) return false;\n', ''],
  ["B2 old start failure kept", BS, '  failedAsks.delete(head);\n  asking.set(head', '  asking.set(head'],
  ["B3 failAsk marks without an ask", BS, '  if (asking.delete(head)) failedAsks.add(head);', '  asking.delete(head); failedAsks.add(head);'],
  ["B4 old failure answers a retry", BS, 'seen.run > entry.from', 'seen.run >= entry.from'],
  ["B5 ready does not turn the board", BS, 'failedAsks.delete(head); return true; }', 'failedAsks.delete(head); return false; }'],
  ["B6 written never noted", BS, '  else if (seen.status === "loading") entry.written = true;\n', ''],
  ["B7 no limit", BS, 'if (entry && Date.now() - entry.at > ASK_LIMIT_MS) failAsk', 'if (false) failAsk'],
  ["B8 gone before written ends press", BS, 'else if (entry && entry.written && (!info.status || info.status.status === "stale"))', 'else if (entry && (!info.status || info.status.status === "stale"))'],
  ["B9 dropped stays busy", BS, '  else if (entry && entry.written && (!info.status || info.status.status === "stale")) asking.delete(info.head!);\n', ''],
  ["B10 loading not busy", BS, '  if (info.status?.status === "loading") return "busy";\n', ''],
  ["B11 start failure not shown", BS, ' || (info.head && failedAsks.has(info.head))) return "failed";', ') return "failed";'],
  ["B12 press while busy", BS, '  if (mode === "busy") return;\n', ''],
  ["B13 retry from -1", BS, 'startAsk(head, Number(button.dataset.run ?? -1))', 'startAsk(head, -1)'],
  ["B14 run not kept on button", BS, 'String(info.status?.status === "failed" ? info.status.run : -1)', 'String(-1)'],
  ["B15 no aria-busy", BS, 'if (mode === "busy") button.setAttribute("aria-busy", "true"); else', 'if (false) button.setAttribute("aria-busy", "true"); else'],
  ["B16 no spinner class", BS, '  if (mode === "busy") svg.setAttribute("class", "board-tab-spinner");\n', ''],
  ["B17 failed icon is sparkle", BS, ': mode === "failed" ? MARKS.failed : mode === "stale" ? MARKS.redo : MARKS.sparkle', ': mode === "stale" ? MARKS.redo : MARKS.sparkle'],
  ["B18 not busy at press", BS, '    paint(tab.ownerDocument, button, "busy");\n', ''],
  ["T1 typing row is a reply", TU, '&& !row.classList.contains("typing") && !!row.dataset.id', '&& !!row.dataset.id'],
  ["T2 notice not a reply", TU, '(row.classList.contains("bot") || row.classList.contains("notice"))', 'row.classList.contains("bot")'],
  ["T3 canAsk ignored", TU, '!(canAsk && id && rows.some(isReply))', '!(id && rows.some(isReply))'],
  ["T4 any board has a tab", TU, '!(canAsk && id && rows.some(isReply))', '!(canAsk && id)'],
  ["T5 timer sorts always", TU, 'if (askWaiting(head)) sort();', 'sort();'],
  ["T6 no limit timer", TU, '    setTimeout(() => { if (askWaiting(head)) sort(); }, ASK_LIMIT_MS + 1000);\n', ''],
  ["T7 not started not shown", TU, 'if (!started) failed();', 'if (!started) {}'],
  ["T8 rejection not shown", TU, '(started) => { if (!started) failed(); }, failed);', '(started) => { if (!started) failed(); }, () => {});'],
  ["T9 failed status read as loading", TU, 'word === "failed" ? "failed" : word === "stale" ? "stale" : "loading"', '"loading"'],
  ["T10 head of no board", TU, '    if (!Array.isArray(unit)) { wanted.push(unit); before = unit; continue; }', '    if (!Array.isArray(unit)) { wanted.push(unit); continue; }'],
  ["T11 canAsk default false", TU, 'askers.get(list)?.() ?? true', 'askers.get(list)?.() ?? false'],
  ["D1 ready does not set summary", DEC, 'if (summary === true && !note && settleAsk(head, "ready")) setBoardMode(id, "summary");', 'if (summary === true && !note && settleAsk(head, "ready")) {}'],
  ["D2 note never asked", DEC, 'const note = summary !== undefined && renderer.boardState ?', 'const note = false && renderer.boardState ?'],
  ["D3 headOf none", DEC, '  for (let i = first - 1; i >= 0; i--) if (state.messages[i]!.role === "user") return state.messages[i]!.id;\n', ''],
  ["D4 headOf any role", DEC, 'if (state.messages[i]!.role === "user") return state.messages[i]!.id;', 'return state.messages[i]!.id;'],
  ["D5 status not marked", DEC, '      if (dataset.boardStatus !== note.status) dataset.boardStatus = note.status;\n', ''],
  ["D6 status not cleared", DEC, '} else if (dataset.boardStatus !== undefined) { delete dataset.boardStatus; delete dataset.boardRun; }', '}'],
  ["D7 canAsk always", DEC, '    for (const renderer of this.renderers.values()) if (renderer.boardAsk) return true;\n    return false;', '    return true;'],
  ["D8 ask any answer", DEC, '.then((started) => started === true, () => false)', '.then((started) => !!started || true, () => false)'],
  ["D9 ask rejection throws", DEC, '.then((started) => started === true, () => false)', '.then((started) => started === true)'],
  ["M1 page cannot ask", MA, '() => this.plugins.decorations.canAsk());', '() => false);'],
  ["G1 automatic failure shown", GR, 'view.state === "failed" && view.requestedBy === "user" ?', 'view.state === "failed" ?'],
  ["G2 loading not reported", GR, '      if (view.state === "loading") return { status: "loading", run };\n', ''],
  ["G3 any answer started", GR, '?.started === true);', '?.started !== false);'],
  ["G4 run not passed", GR, 'const run = view.attempt ?? 0;', 'const run = 0;'],
  ["C1 settle any board", CA, '      if (state.open === undefined || state.messageIds[0] !== source[0]!.id) continue;', '      if (state.open === undefined) continue;'],
  ["C2 stale kept", CA, '      if (state.open !== signature) { book.delete(key); continue; }\n', ''],
  ["C3 stale not removed", CA, 'if (state.open !== signature) { book.delete(key); continue; }', 'if (state.open !== signature) { continue; }'],
  ["C4 ready settled not cached", CA, '      if (state.phase === "ready") this.options.cache.store(key, state.bullets, state.model, state.requestedBy);\n', ''],
  ["C5 settled stays open", CA, '      state.open = undefined;\n      if (state.phase', '      if (state.phase'],
  ["C6 open summary cached at once", CA, '        if (state.open === undefined) this.options.cache.store(', '        this.options.cache.store('],
  ["C7 never open", CA, 'this.beginInterval(chat, source, false, !chat.records.slice(from + 1).some((m) => m.role === "user"));', 'this.beginInterval(chat, source, false, false);'],
  ["C8 restore no user short", CA, '(isLongBoard(source, threshold) || cached.requestedBy === "user")', 'isLongBoard(source, threshold)'],
  ["C9 restore any short", CA, '(isLongBoard(source, threshold) || cached.requestedBy === "user")', 'true'],
  ["C10 signature ids only", CA, 'source.map((m) => `${m.id}:${m.text.length}`).join("|")', 'source.map((m) => m.id).join("|")'],
  ["C11 attempt not set", CA, '    state.attempt = ticket;\n', ''],
  ["C12 boardClosed no settle", CA, '    this.settleOpen(chat, source);\n', ''],
  ["C13 open never marked", CA, '    if (open) state.open = boardSignature(messages);\n', ''],
  ["C14 restore skips reply check", CA, '      if (!replyCount(source)) continue;\n', ''],
  // New for the stale summary and its second button.
  ["N1 stale never flagged", CA, 'state.phase === "ready" && grown(chat.records, position, state) ?', 'false ?'],
  ["N2 stale counts any row", CA, 'if (isSummaryReply(record) && !isOpenQuestion(record) && !covered.has(record.id)) return true;', 'if (!covered.has(record.id)) return true;'],
  ["N3 stale counts an open question", CA, 'if (isSummaryReply(record) && !isOpenQuestion(record) && !covered.has(record.id)) return true;', 'if (isSummaryReply(record) && !covered.has(record.id)) return true;'],
  ["N4 stale reads past your next line", CA, 'records[i]!.role !== "user"; i++) {', 'true; i++) {'],
  ["N5 keeps a summary still being written", CA, 'old.phase === "ready" && !old.replaces) replaces', '!old.replaces) replaces'],
  ["N6 automatic keeps the old one", CA, 'if (!automatic && !replaces && old.phase', 'if (!replaces && old.phase'],
  ["N7 adopt keeps the old one", CA, '    if (book?.get(state.key) === state) book.delete(replaced);\n', ''],
  ["N8 adopt without the in-book check", CA, 'if (book?.get(state.key) === state) book.delete(replaced);', 'book?.delete(replaced);'],
  ["N9 refresh of a gone one is hidden", CA, 'state.phase !== "ready" && book!.get(state.replaces)?.phase === "ready") refreshing', 'state.phase !== "ready") refreshing'],
  ["N10 refresh failed shown as loading", CA, 'refreshing.get(state.key)!.phase === "failed" ? "failed" as const : "loading" as const', '"loading" as const'],
  ["N11 refresh attempt is the old one", CA, 'attempt: refreshing.get(state.key)!.attempt } }', 'attempt: state.attempt } }'],
  ["N12 refresh also its own view", CA, '      if (refreshes.has(state)) continue;\n', ''],
  ["N13 cache hit does not adopt", CA, '    else { this.adopt(chat.id, state); this.options.changed(chat.id); }', '    else { this.options.changed(chat.id); }'],
  ["N14 success does not adopt", CA, '        if (kind === "interval") this.adopt(chat.id, state);\n', ''],
  ["N15 replaces never set", CA, '    if (replaces) state.replaces = replaces;\n', ''],
  ["N16 old one never kept", CA, 'if (!automatic && !replaces && old.phase === "ready" && !old.replaces) replaces = oldKey; else book.delete(oldKey);', 'book.delete(oldKey);'],
  ["N17 kept one that is itself replaced", CA, '&& old.phase === "ready" && !old.replaces) replaces', '&& old.phase === "ready") replaces'],
  ["N18 stale not reported", GR, ': view.stale ? { status: "stale", run: view.attempt ?? 0 } : undefined;', ': undefined;'],
  ["N19 refresh failure reported as loading", GR, '{ status: view.refresh.state, run: view.refresh.attempt }', '{ status: "loading", run: view.refresh.attempt }'],
  ["N20 refresh run is the summary's", GR, 'run: view.refresh.attempt }', 'run: view.attempt ?? 0 }'],
  ["N21 second button without your line", BS, 'if (!info.mode || !info.head || !info.status) return null;', 'if (!info.mode || !info.status) return null;'],
  ["N22 second button on a fresh summary", BS, 'if (!info.mode || !info.head || !info.status) return null;', 'if (!info.mode || !info.head) return null;'],
  ["N23 second button without a summary", BS, 'if (!info.mode || !info.head || !info.status) return null;', 'if (!info.head || !info.status) return null;'],
  ["N24 dropped refresh stays busy", BS, ' && (!info.status || info.status.status === "stale")) asking.delete', ' && !info.status) asking.delete'],
  ["N25 ready old one answers the press", DEC, 'if (summary === true && !note && settleAsk(head, "ready"))', 'if (summary === true && settleAsk(head, "ready"))'],
  ["N26 stale only asked for not ready", DEC, 'const note = summary !== undefined && renderer.boardState ?', 'const note = summary === false && renderer.boardState ?'],
  ["N27 status of a ready summary not read", TU, 'const marked = summary ?? rows.find((row) => !!row.dataset.boardStatus);', 'const marked = summary ? undefined : rows.find((row) => !!row.dataset.boardStatus);'],
  ["N28 stale word read as loading", TU, 'word === "stale" ? "stale" : "loading"', '"loading"'],
  ["N29 second button on the first", CSS, 'body.chat-board .board-tab-redo { left: 42px; }', 'body.chat-board .board-tab-redo { left: 14px; }'],
  ["N30 stale colour muted", CSS, '[data-mode="stale"] { color: var(--orange-text); }', '[data-mode="stale"] { color: var(--muted); }'],
  ["N31 footer button hidden outside the board style too", CSS, 'body.chat-board .interval-summary-trigger { display: none; }', '.interval-summary-trigger { display: none; }'],
  ["N32 footer button not hidden in the board style", CSS, 'body.chat-board .interval-summary-trigger { display: none; }\n', ''],
  ["N33 stale press asks nothing", BS, 'if (mode === "idle" || mode === "failed" || mode === "stale") {', 'if (mode === "idle" || mode === "failed") {'],
  ["N34 second button not busy at press", BS, '    redo ??= addButton(doc, element, "board-tab-button board-tab-redo");\n    paint(doc, redo, again);', '    redo ??= addButton(doc, element, "board-tab-button board-tab-redo");\n    paint(doc, redo, again === "busy" ? "stale" : again);'],
  ["N35 second button removed never", BS, '  } else redo?.remove();', '  }'],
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
