// @vitest-environment jsdom
// Chinese input (Zhuyin, Pinyin) in the chat box is never cut off by what happens around it: while an input method
// composes in the box (compositionstart .. compositionend), a chat state (a streamed reply, a worker's note), a plugin
// loading, the app's or a plugin's focus call, or a draft coming back put no transaction into the editor and do not move
// the focus or the selection. What they wanted to change goes in once the candidate is committed.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { sent } from "../../../Web/src/bridge";
import { Composer } from "../../../Web/src/composer";
import type { ChatState } from "../../../Web/src/types";

const state = (botID: string, overrides: Partial<ChatState> = {}) => ({
  botID, botName: botID, messages: [], working: false, avatar: "", placeholder: "Message A…",
  replyingTo: null, pendingFiles: [], components: {}, ...overrides,
} as unknown as ChatState);

let composer: Composer | undefined;
beforeEach(() => { sent.length = 0; document.body.innerHTML = ""; vi.useFakeTimers(); });
afterEach(() => {
  composer?.view.destroy();
  composer = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = "";
});

/** A composer in chat A, focused, counting every transaction that reaches its editor from now on. */
function setup(): { box: Composer; transactions: () => number } {
  const box = new Composer(document.body);
  composer = box;
  box.update(state("A"));
  let count = 0;
  box.addExtension(EditorView.updateListener.of((update) => { count += update.transactions.length; }));
  box.view.contentDOM.focus();
  expect(box.view.hasFocus).toBe(true);
  return { box, transactions: () => count };
}

const compose = (box: Composer, type: "compositionstart" | "compositionend", data = "") =>
  box.view.contentDOM.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));

/** What CodeMirror does when it reads the input method's marked text from the DOM: typing, which is allowed. */
const typeMarked = (box: Composer, text: string) => box.view.dispatch({
  changes: { from: box.view.state.doc.length, insert: text }, userEvent: "input.type.compose",
});

it("chat states arriving during a composition put no transaction into the editor and keep focus, text and caret", () => {
  const { box, transactions } = setup();
  box.insert("你好");
  compose(box, "compositionstart");
  typeMarked(box, "ㄋㄧˇ");
  const before = transactions();
  const caret = box.view.state.selection.main.head;
  // A streamed reply, a worker's note, the bot renamed (a new placeholder): many states while the candidate is chosen.
  for (let i = 0; i < 5; i++) box.update(state("A", { working: i % 2 === 0, placeholder: i < 3 ? "Message A…" : "Message Ada…" }));
  vi.advanceTimersByTime(1_000);
  expect(transactions()).toBe(before);
  expect(box.text).toBe("你好ㄋㄧˇ");
  expect(box.view.state.selection.main.head).toBe(caret);
  expect(document.activeElement).toBe(box.view.contentDOM);
  expect(box.view.contentDOM.getAttribute("aria-placeholder")).toBe("Message A…");
  // The candidate is committed: the newest placeholder goes in once, after it.
  compose(box, "compositionend", "你");
  vi.advanceTimersByTime(0);
  expect(box.view.contentDOM.getAttribute("aria-placeholder")).toBe("Message Ada…");
  expect(transactions()).toBe(before + 1);
});

it("an unchanged placeholder never reconfigures the editor, composing or not", () => {
  const { box, transactions } = setup();
  const before = transactions();
  for (let i = 0; i < 10; i++) box.update(state("A", { working: i % 2 === 0 }));
  expect(transactions()).toBe(before);
});

it("focus calls during a composition do not reach the editor (no selection reset); after it they do", () => {
  const focus = vi.spyOn(EditorView.prototype, "focus");
  const { box } = setup();
  compose(box, "compositionstart");
  typeMarked(box, "ㄓ");
  box.focus(); // the app's ccb.focus (the shell's focusComposer)
  box.view.focus(); // a plugin's ccb.composer.view.focus()
  expect(focus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(box.view.contentDOM);
  compose(box, "compositionend", "中");
  box.focus();
  expect(focus).toHaveBeenCalledTimes(1);
});

it("a plugin's extension added or removed during a composition goes in after it, in order", () => {
  const { box, transactions } = setup();
  compose(box, "compositionstart");
  typeMarked(box, "ㄅ");
  const before = transactions();
  let seen = 0;
  const remove = box.addExtension(EditorView.updateListener.of(() => { seen += 1; }));
  expect(transactions()).toBe(before);
  compose(box, "compositionend", "不");
  vi.advanceTimersByTime(0);
  expect(transactions()).toBe(before + 1);
  expect(seen).toBeGreaterThan(0);
  remove();
  box.insert("x");
  const afterRemove = seen;
  box.insert("y");
  expect(seen).toBe(afterRemove);
});

it("a composition left open when the box loses focus does not hold changes for good", () => {
  const { box } = setup();
  compose(box, "compositionstart");
  typeMarked(box, "ㄇ");
  box.update(state("A", { placeholder: "Message Ann…" }));
  expect(box.view.contentDOM.getAttribute("aria-placeholder")).toBe("Message A…");
  box.view.contentDOM.blur(); // no compositionend reaches the box
  vi.advanceTimersByTime(0);
  expect(box.view.contentDOM.getAttribute("aria-placeholder")).toBe("Message Ann…");
});

it("words being composed before the first chat state are kept as that chat's draft, not replaced by an empty one", () => {
  const box = new Composer(document.body);
  composer = box;
  box.view.contentDOM.focus();
  compose(box, "compositionstart");
  typeMarked(box, "ㄋㄧˇ");
  box.update(state("A"));
  expect(box.text).toBe("ㄋㄧˇ");
  compose(box, "compositionend", "你");
  box.view.dispatch({ changes: { from: 0, to: box.view.state.doc.length, insert: "你" }, userEvent: "input.type.compose" });
  box.update(state("B"));
  box.update(state("A"));
  expect(box.text).toBe("你");
});

it("a kept draft coming back does not overwrite a composition that has just started in the empty box", () => {
  const { box } = setup();
  compose(box, "compositionstart");
  box.setDrafts({ A: { text: "from yesterday", cursor: 3 } });
  expect(box.text).toBe("");
  typeMarked(box, "ㄗ");
  expect(box.text).toBe("ㄗ");
});
