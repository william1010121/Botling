// TEMPORARY review harness (L-010, CS-09) for bot/board-adjust's board container review: one run, one connection. The related desktop and Web
// tests once with no mutant (the baseline: a failure voids the batch), the whole Web suite once (information), then each mutant of the review's
// fixes (patch, npm run build, the cheapest related tests first, restore). Removed again in the next commit.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const DESKTOP = ["notes-board", "chat-spacing", "compact-chat", "long-reply", "card-layout", "subagent-rendering", "worker-waiting-view", "seen-heads"]
  .map((f) => `test/unit/${f}.test.ts`)
  .concat(["builtin-plugins/botling.pin-area/test/ui.test.ts", "builtin-plugins/botling.pin-area/test/web.test.ts", "builtin-plugins/botling.chat-extras/test/fold.test.ts",
    "builtin-plugins/botling.catchup/test/group.test.ts", "builtin-plugins/botling.catchup/test/flicker.test.ts"]);
const WEB = ["notes-board", "chat-css-split", "tokens", "history-paging", "history-window", "patch", "flicker", "chat", "subagent", "decorations",
  "media-keep", "link-menu", "subagent-speed", "call-in-status", "worker-waiting", "concurrent-runs", "subagent-placement"].map((f) => `test/${f}.test.ts`);
const WEB_CONFIG = resolve("../Web/vitest.config.ts");

/** [name, file, from, to, the test file expected to kill it: "D" desktop notes-board, "W" Web notes-board] */
const MUTANTS: Array<[string, string, string, string, "D" | "W"]> = [
  ["F1 a wheel up does not stop the board's follow", "../Web/src/board-follow.ts", "if (board) this.state(board).stuck = false;", "if (board) void board;", "D"],
  ["F1b a wheel down stops it too", "../Web/src/board-follow.ts", "const board = event.deltaY < 0 ? wheelBoard(event) : null;", "const board = wheelBoard(event);", "D"],
  ["F2 the empty board is display: none again", "../Web/src/chat/07-notes-board.css", ".board.board-empty { display: contents; }", ".board.board-empty { display: none; }", "D"],
  ["F3a the place inside the board is not kept", "../Web/src/main.ts", "    if (anchor.inner) this.boardFollow.keep(anchor.inner);\n", "", "W"],
  ["F3b the place inside the board is not taken", "../Web/src/main.ts", "const inner = isBoard(element) ? this.boardFollow.placeIn(element) : null;", "const inner = null;", "W"],
  ["F3c keep moves the newest board while it follows", "../Web/src/board-follow.ts", " || (board === this.newest() && this.state(board).stuck)) return;", ") return;", "D"],
  ["F3d keep scrolls a board taken off the page", "../Web/src/board-follow.ts", "if (!place.row.isConnected || !isBoard(board)", "if (!isBoard(board)", "D"],
  ["F3e placeIn takes a row with no height", "../Web/src/board-follow.ts", "if (rect.height > 0 && rect.bottom > frame.top", "if (rect.bottom > frame.top", "D"],
  ["F3f placeIn takes a row scrolled out above", "../Web/src/board-follow.ts", "rect.height > 0 && rect.bottom > frame.top && rect.top < frame.bottom", "rect.height > 0 && rect.top < frame.bottom", "D"],
  ["M8 newest board not followed after a regroup", "../Web/src/main.ts", "      this.boardFollow.update();\n    });", "    });", "W"],
];

const summary = (text: string) => text.split("\n").filter((line) => /FAIL|✗|×|Tests |Test Files|AssertionError|Error:/.test(line)).slice(0, 12).join("\n");
const runDesktop = (files = DESKTOP, bail = true) => {
  const out = spawnSync("npx", ["vitest", "run", ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const runWeb = (files: string[] = WEB, bail = true) => {
  const out = spawnSync("npx", ["vitest", "run", "--root", "../Web", "--config", WEB_CONFIG, ...files, ...(bail ? ["--bail", "1"] : []), "--reporter=dot"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, tail: summary(`${out.stdout}\n${out.stderr}`) };
};
const build = () => execFileSync("npm", ["run", "build"], { encoding: "utf8", stdio: "pipe" });

describe("review batch", () => {
  it("baseline, then each mutant", () => {
    if (!existsSync("../Web/node_modules")) symlinkSync("../desktop/node_modules", "../Web/node_modules");
    build();
    const baseD = runDesktop(DESKTOP, false);
    const baseW = runWeb(WEB, false);
    console.log(`REVIEW baseline desktop: ${baseD.code === 0 ? "PASS" : "FAIL"}\n${baseD.tail}`);
    console.log(`REVIEW baseline web: ${baseW.code === 0 ? "PASS" : "FAIL"}\n${baseW.tail}`);
    expect(baseD.code, "desktop baseline fails: the batch is void").toBe(0);
    expect(baseW.code, "web baseline fails: the batch is void").toBe(0);
    const allWeb = runWeb([], false);
    console.log(`REVIEW whole Web suite (information): ${allWeb.code === 0 ? "PASS" : "FAIL"}\n${allWeb.tail}`);

    const survived: string[] = [];
    const notApplied: string[] = [];
    for (const [name, file, from, to, scope] of MUTANTS) {
      const original = readFileSync(file, "utf8");
      if (!original.includes(from)) { notApplied.push(name); console.log(`REVIEW ${name}: NOT APPLIED`); continue; }
      try {
        writeFileSync(file, original.replace(from, to));
        build();
        const first = scope === "D" ? runDesktop(["test/unit/notes-board.test.ts"]) : runWeb(["test/notes-board.test.ts"]);
        const killed = first.code !== 0 || runDesktop().code !== 0 || runWeb().code !== 0;
        console.log(`REVIEW ${name}: ${killed ? "killed" : "SURVIVED"}${first.code !== 0 ? ` | ${first.tail.split("\n").find((line) => /FAIL|×/.test(line)) ?? ""}` : " (not by its probe file)"}`);
        if (!killed) survived.push(name);
      } finally {
        writeFileSync(file, original);
      }
    }
    build();
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", "Web", "desktop/src", "desktop/test", "desktop/builtin-plugins"], { cwd: "..", encoding: "utf8" }).trim();
    console.log(`REVIEW summary: ${MUTANTS.length} mutants, ${survived.length} survived ${JSON.stringify(survived)}, ${notApplied.length} not applied ${JSON.stringify(notApplied)}; tree ${dirty ? `DIRTY\n${dirty}` : "clean"}`);
    expect(notApplied).toEqual([]);
    expect(dirty).toBe("");
  }, 3_600_000);
});
