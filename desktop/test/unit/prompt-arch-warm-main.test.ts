// Prompt architecture B3 (M3): a main bot's routine note no longer carries the project list, so a WARM main bot (awake, no wake line this turn) is
// given the list by `compose()` on a routine turn: exactly once. A bot that is not the main bot gets none; a queued "the list changed" note (which
// carries the whole list) stands in for it. `briefAwakeMainBot` is what queues that note.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import { saveProjectRow } from "../../src/core/projects";
import { routinePrompt, parseRoutine } from "../../src/core/routines";
import { NOTE_PROJECT_LIST_CHANGED } from "../../src/core/prompt-arch/notes";
import { tempDir } from "../helpers";

const PROJECT = "6AC64E3A-C7D7-4000-8000-000000000001";
const LIST = "(App: Project list.";
const count = (text: string, part: string) => text.split(part).length - 1;

const cores: Core[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.shutdown().catch(() => {}); });

function fixture() {
  const dir = tempDir("warm-main");
  const folder = tempDir("warm-main-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: PROJECT, name: "flux-k8s", folder, avatar: "cloud" });
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  cores.push(core);
  const main = core.mainBot() as any;
  const project = (core as any).bots.get(PROJECT) as any;
  const routine = (bot: any, role: "main" | "manager") => {
    const turn = bot.newTurn("app", routinePrompt(parseRoutine("* * * * * Ping: say hi")!, role), null);
    turn.routine = true;
    return turn;
  };
  return { core, main, project, routine };
}

/**
 * What `briefAwakeMainBot` hands the main bot. `Bot.queueNote` keeps a note only while the head is running (an asleep bot reads it at its wake), and
 * this fixture has no head: the note is caught, then put in the slot as a running bot's would be.
 */
function briefed(core: Core, main: any): string {
  const notes: string[] = [];
  vi.spyOn(main, "queueNote").mockImplementation((note: unknown) => { notes.push(String(note)); });
  core.briefAwakeMainBot();
  expect(notes).toHaveLength(1);
  main.delivery.queueNote(notes[0]);
  return notes[0];
}

describe("a warm main bot's routine turn", () => {
  it("carries the project list once, ahead of the routine's own note", () => {
    const { main, routine } = fixture();
    const text: string = main.compose(routine(main, "main"), false);
    expect(count(text, LIST)).toBe(1);
    expect(count(text, '(App: Time for the routine "Ping". say hi)')).toBe(1);
    expect(text.indexOf(LIST)).toBeLessThan(text.indexOf("(App: Time for the routine"));
    expect(text).toContain("flux-k8s");
  });

  it("a turn that is not a routine is its words and nothing else", () => {
    const { main } = fixture();
    expect(main.compose(main.newTurn("app", "(App: something)", null), false)).toBe("(App: something)");
  });

  it("a project bot's routine turn is its note alone (the list is the main bot's)", () => {
    const { project, routine } = fixture();
    const text: string = project.compose(routine(project, "manager"), false);
    expect(text).not.toContain(LIST);
    expect(text).toContain('(App: Time for the routine "Ping": say hi.');
  });

  it("a queued 'the list changed' note is the list: told once, not twice", () => {
    const { core, main, routine } = fixture();
    briefed(core, main);
    const text: string = main.compose(routine(main, "main"), false);
    expect(count(text, LIST)).toBe(1);
    expect(text).toContain(NOTE_PROJECT_LIST_CHANGED);
    expect(main.queuedNote).toBeNull();
    // Said once: the next routine turn carries the list again, as a plain warm routine turn does.
    const next: string = main.compose(routine(main, "main"), false);
    expect(count(next, LIST)).toBe(1);
    expect(next).not.toContain(NOTE_PROJECT_LIST_CHANGED);
  });
});

describe("briefAwakeMainBot", () => {
  it("queues the 'changed' note with the whole current list for the main bot's next message", () => {
    const { core, main } = fixture();
    expect(main.queuedNote).toBeNull();
    const note = briefed(core, main);
    expect(note.startsWith(NOTE_PROJECT_LIST_CHANGED + LIST)).toBe(true);
    expect(note).toContain("flux-k8s");
    expect(main.queuedNote).toBe(note);
    const text: string = main.compose(main.newTurn("user", "hello", null), false);
    expect(text).toContain(NOTE_PROJECT_LIST_CHANGED);
    expect(count(text, LIST)).toBe(1);
    expect(main.queuedNote).toBeNull();
  });
});
