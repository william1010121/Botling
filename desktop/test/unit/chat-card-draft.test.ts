// @vitest-environment jsdom
// A half-filled choices card keeps its frame (ticks and typed words are in it) while the chat's list is emptied.
import { afterEach, expect, it } from "vitest";
import { parkCards, restoreCards } from "../../../Web/src/card-park";
import type { ComponentFrame } from "../../../Web/src/component-page";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
// jsdom has no moveBefore: a plain move stands in.
(Element.prototype as unknown as { moveBefore(node: Node, before: Node | null): void }).moveBefore = function (this: Element, node, before) { this.insertBefore(node, before); };

const list = document.createElement("div");
afterEach(() => { list.innerHTML = ""; document.body.innerHTML = ""; });

function card(key: string, data = "{}", drawn = data): ComponentFrame {
  document.body.append(list);
  const frame = document.createElement("iframe") as ComponentFrame;
  frame.className = "component-frame";
  frame.ccbKey = `${key}/choices`;
  frame.ccbData = data;
  frame.ccbDrawn = drawn;
  const wrap = document.createElement("div");
  wrap.append(frame);
  list.append(wrap);
  return frame;
}

/** Leaves the chat (the list is emptied). */
function leave() { parkCards(list); list.innerHTML = ""; }

it("gives the card its own frame back, and never another card", () => {
  const first = card("one");
  leave();
  const other = card("two");
  restoreCards(list);
  expect(list.querySelector("iframe")).toBe(other);
  leave();
  const again = card("one");
  const answer = () => {};
  again.ccbAnswer = answer;
  restoreCards(list);
  expect(list.querySelector("iframe")).toBe(first);
  expect(first.ccbAnswer).toBe(answer);
});

it("drops the kept frame when the card is answered or asks something else", () => {
  const first = card("three");
  leave();
  const answered = card("three", '{"chosen":1}');
  restoreCards(list);
  expect(list.querySelector("iframe")).toBe(answered);
  expect(first.isConnected).toBe(false);
});

it("keeps nothing of a card already answered, or one that sent its answer", () => {
  const done = card("four", '{"chosen":0}');
  const sent = card("five");
  // The frame's own message, as the page hears it.
  window.dispatchEvent(new MessageEvent("message", { data: { ccb: "answer", index: 0 }, source: sent.contentWindow }));
  leave();
  expect(done.isConnected).toBe(false);
  expect(sent.isConnected).toBe(false);
});
