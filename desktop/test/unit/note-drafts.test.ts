// @vitest-environment jsdom
// The Note tab's unsaved words: the app removes the tab's frame with no warning, so the words go to the plugin's
// program part as they are typed (draft.js), which saves them when the tab stops (drafts.ts). A newer note on disk is
// never overwritten: refused words are kept and offered the next time the tab opens the note.
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activate as activateHost } from "../../builtin-plugins/botling.note/src/host";
import { readNote, writeNote } from "../../src/core/bot-note";
import { desktop, tempDir, until } from "../helpers";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

function program(text: string) {
  const dir = tempDir("note-drafts");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "note.md");
  writeFileSync(file, text);
  const methods = new Map<string, (params: unknown) => unknown>(), storage = new Map<string, unknown>();
  const subscriptions: (() => void)[] = [];
  activateHost({
    subscriptions, ui: { expose: (name: string, run: (params: unknown) => unknown) => (methods.set(name, run), () => {}), emit() {} },
    events: { on: () => () => {} }, bots: { list: async () => [] },
    storage: { get: (key: string) => storage.get(key), set: (key: string, value: unknown) => void storage.set(key, value) },
    notes: { read: async () => readNote(file), write: async (_bot: string, words: string, o: { base?: number }) => writeNote(file, words, o.base) },
  } as never);
  const call = async (name: string, params: object = {}) => await methods.get(name)!({ botId: "B", ...params }) as any;
  const disk = () => readFileSync(file, "utf8");
  /** Someone else (a bot, an editor) writes the note. */
  const other = (words: string) => { writeFileSync(file, words); utimesSync(file, Date.now() / 1000 + 60, Date.now() / 1000 + 60); };
  return { call, disk, other, storage, methods };
}

describe("the program part", () => {
  it("saves words the tab never saved, after the tab's own save has had its turn", async () => {
    vi.useFakeTimers();
    const note = program("start");
    const { mtime } = await note.call("read", { initial: true, ed: "a" });
    await note.call("draft", { text: "start typed", base: mtime, ed: "a" });
    await vi.advanceTimersByTimeAsync(700);
    expect(note.disk()).toBe("start");
    await vi.advanceTimersByTimeAsync(2500);
    expect(note.disk()).toBe("start typed");
    expect(await note.call("read", { initial: true, ed: "b" })).not.toHaveProperty("draft");
  });

  it("saves what waits before the next tab reads the note", async () => {
    const note = program("start");
    const { mtime } = await note.call("read", { initial: true, ed: "a" });
    await note.call("draft", { text: "start typed", base: mtime, ed: "a" });
    expect((await note.call("read", { initial: true, ed: "b" })).text).toBe("start typed");
  });

  it("keeps words typed during the tab's own save: they are based on it, not refused by it", async () => {
    const note = program("start");
    const { mtime } = await note.call("read", { initial: true, ed: "a" });
    const saving = note.call("write", { text: "start one", base: mtime, ed: "a" });
    await note.call("draft", { text: "start one two", base: mtime, ed: "a" });
    await saving;
    expect((await note.call("read", { initial: true, ed: "b" })).text).toBe("start one two");
  });

  it("does not rebase another tab's words on a save of this one", async () => {
    const note = program("start");
    const { mtime } = await note.call("read", { initial: true, ed: "a" });
    await note.call("write", { text: "from a", base: mtime, ed: "a" });
    await note.call("draft", { text: "from b", base: mtime, ed: "b" });
    const next = await note.call("read", { initial: true, ed: "c" });
    expect(note.disk()).toBe("from a");
    expect(next.draft.text).toBe("from b");
  });

  it("saves another tab's waiting words before this one's save", async () => {
    const note = program("start");
    const { mtime } = await note.call("read", { initial: true, ed: "a" });
    await note.call("draft", { text: "from a", base: mtime, ed: "a" });
    expect((await note.call("write", { text: "from b", base: mtime, ed: "b" })).saved).toBe(false);
    expect(note.disk()).toBe("from a");
  });

  it("never writes over a newer note, and offers the words until they are settled", async () => {
    const note = program("start");
    const { mtime } = await note.call("read", { initial: true, ed: "a" });
    note.other("the bot's");
    await note.call("draft", { text: "start mine", base: mtime, ed: "a" });
    const again = await note.call("read", { initial: true, ed: "b" });
    expect(note.disk()).toBe("the bot's");
    expect(again).toMatchObject({ text: "the bot's", draft: { text: "start mine", base: mtime } });
    // Left without choosing: still offered.
    expect((await note.call("read", { initial: true, ed: "c" })).draft.text).toBe("start mine");
    // A save of a tab that was not offered them does not drop them.
    const other = await note.call("write", { text: "someone else", base: again.mtime, ed: "x" });
    expect((await note.call("read", { initial: true, ed: "d" })).draft.text).toBe("start mine");
    // The tab that holds them chooses them: saved and gone.
    await note.call("write", { text: "start mine", base: other.mtime, ed: "d" });
    expect(note.disk()).toBe("start mine");
    expect(await note.call("read", { initial: true, ed: "e" })).not.toHaveProperty("draft");
  });

  it("drops the words when the user takes the other version", async () => {
    const note = program("start");
    const { mtime } = await note.call("read", { initial: true, ed: "a" });
    note.other("the bot's");
    expect((await note.call("write", { text: "start mine", base: mtime, ed: "a" })).saved).toBe(false);
    await note.call("discard", { ed: "a" });
    expect(await note.call("read", { initial: true, ed: "b" })).not.toHaveProperty("draft");
  });
});

describe("the tab", () => {
  async function tab(note: ReturnType<typeof program>) {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); // jsdom has none
    const { activate } = await import(/* @vite-ignore */ join(desktop, "out", "builtin-plugins", "botling.note", "dist", "web.js"));
    const root = document.createElement("div");
    document.body.append(root);
    const calls: string[] = [], done: string[] = [];
    const host = (method: string, params: object) => { calls.push(method); return Promise.resolve(note.methods.get(method)?.(params) ?? null).finally(() => done.push(method)); };
    let dispose = () => {};
    activate({ context: { botId: "B" }, host: { call: host }, on: () => () => {}, panels: { register: (_id: string, mount: (el: HTMLElement) => () => void) => { dispose = mount(root); } } });
    return { root, calls, answers: (method: string) => done.filter((name) => name === method).length, dispose: () => dispose() };
  }
  const type = async (root: HTMLElement, add: string) => {
    await until(() => !!root.querySelector(".nl"));
    if (!root.querySelector(".nl-active textarea")) [...root.querySelectorAll(".nl")].at(-1)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    await until(() => !!root.querySelector(".nl-active textarea"));
    const box = root.querySelector<HTMLTextAreaElement>(".nl-active textarea")!;
    box.value += add;
    box.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const button = (root: HTMLElement, label: string) => [...root.querySelectorAll("button")].find((b) => b.textContent === label);

  it("tells the program part when the tab is left, and shows kept words with the choice", async () => {
    const note = program("start");
    const first = await tab(note);
    await type(first.root, " mine");
    window.dispatchEvent(new Event("blur"));
    expect(first.calls).toContain("draft"); // before any save: nothing has been awaited since the keystroke
    expect(first.calls).not.toContain("write");
    note.other("the bot's");
    first.dispose();
    first.root.remove();

    const second = await tab(note);
    await until(() => !!button(second.root, "Keep mine"));
    expect(note.disk()).toBe("the bot's");
    button(second.root, "Keep mine")!.click();
    await until(() => note.disk() === "start mine");
    second.dispose();
  });

  /** A tab left with words the newer note on disk refused. */
  async function refused(note: ReturnType<typeof program>) {
    const first = await tab(note);
    await type(first.root, " mine");
    window.dispatchEvent(new Event("blur"));
    note.other("the bot's");
    first.dispose();
    first.root.remove();
    const second = await tab(note);
    await until(() => !!button(second.root, "Keep mine"));
    return second;
  }

  it("keeps restored words based on their own version: typing on does not write over the newer note", async () => {
    const note = program("start");
    const second = await refused(note);
    await type(second.root, " more");
    await until(() => second.answers("write") === 1);
    expect(note.disk()).toBe("the bot's");
    expect(button(second.root, "Keep mine")).toBeTruthy();
    second.dispose();
  });

  it("forgets the kept words once the other version is taken", async () => {
    const note = program("start");
    const second = await refused(note);
    button(second.root, "Load their version")!.click();
    await until(() => second.answers("discard") === 1);
    second.dispose();
    second.root.remove();
    const third = await tab(note);
    await until(() => third.answers("read") === 1 && !!third.root.querySelector(".nl"));
    expect(button(third.root, "Keep mine")).toBeFalsy();
    third.dispose();
  });
});

describe("how often the words are sent", () => {
  async function sender() {
    vi.useFakeTimers();
    // @ts-expect-error plain JavaScript, as the editor is
    const { draftSender } = await import("../../builtin-plugins/botling.note/src/draft.js");
    const call = vi.fn(() => Promise.resolve());
    const drafts = draftSender({ host: { call } }, () => ({ text: "x" }));
    return { call, drafts, wait: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
  }

  it("sends at a pause, and every 1.5 s of typing with no pause", async () => {
    const { call, drafts, wait } = await sender();
    drafts.touch();
    await wait(299);
    expect(call).toHaveBeenCalledTimes(0);
    await wait(1);
    expect(call).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 300; i++) { drafts.touch(); await wait(200); } // a minute of steady typing
    expect(call.mock.calls.length - 1).toBeGreaterThanOrEqual(35);
    expect(call.mock.calls.length - 1).toBeLessThanOrEqual(40);
    drafts.stop();
  });

  it("sends what waits when the pointer leaves, and nothing more while it rests outside", async () => {
    const { call, drafts, wait } = await sender();
    const leave = () => document.documentElement.dispatchEvent(new MouseEvent("mouseleave"));
    leave();
    expect(call).toHaveBeenCalledTimes(0); // nothing waits
    drafts.touch();
    leave();
    expect(call).toHaveBeenCalledTimes(1);
    // Typing on with the pointer outside: no crossing, so the usual pace.
    for (let i = 0; i < 10; i++) { drafts.touch(); await wait(200); }
    expect(call).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event("compositionstart"));
    drafts.touch();
    leave();
    expect(call).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event("compositionend"));
    drafts.stop();
  });

  it("holds an input method's text until the composition ends", async () => {
    const { call, drafts, wait } = await sender();
    document.dispatchEvent(new Event("compositionstart"));
    drafts.touch();
    await wait(5000);
    expect(call).toHaveBeenCalledTimes(0);
    document.dispatchEvent(new Event("compositionend"));
    await wait(0);
    expect(call).toHaveBeenCalledTimes(1);
    drafts.stop();
  });
});
