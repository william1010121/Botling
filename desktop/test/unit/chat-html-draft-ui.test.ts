// @vitest-environment jsdom
// html_render takes over a draft card on the page: the same frame stays on screen (html-render-card.ts).
import { afterEach, expect, it, vi } from "vitest";
import { keepFrames } from "../../../Web/src/component-frames";
import { sent } from "../../../Web/src/bridge";
import { setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { botBody } from "../../../Web/src/message-body";
import type { ComponentInfo, MessageView } from "../../../Web/src/types";
import { HTML_RENDER_COMPONENT, HTML_RENDER_INFO } from "../../src/contract/html-render";

const info: ComponentInfo = { ...HTML_RENDER_INFO, sizes: ["4x2"], working: false, hasPrevious: false };
const OLD = "PCFkb2N0eXBlIGh0bWw+";
const NEW = "PCFkb2N0eXBlIGh0bWw+PHA+Mg==";
const draft = { id: "a".repeat(64), title: "counts", slot: "p1", draft: true };
const final = { id: "b".repeat(64), title: "Counts", slot: "p1" };
const documents: Record<string, string> = { [draft.id]: OLD, [final.id]: OLD, ["c".repeat(64)]: NEW };

afterEach(() => {
  document.body.replaceChildren();
  sent.length = 0;
  vi.useRealTimers();
});

const settled = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

let number = 0;
function chat() {
  setHtmlRenderCard(HTML_RENDER_COMPONENT, info, async (_bot, _message, id) => documents[id] ?? null);
  const messageId = `reply-${++number}`;
  const reply = (htmlRenders: MessageView["htmlRenders"], text = "") => botBody({
    id: messageId, role: "bot", text, stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false,
    htmlRenders, attachments: null, replyTo: null, replyPreview: null, openable: false,
  }, {}, "bot");
  let shown = reply([draft]);
  document.body.append(shown);
  return {
    async redraw(htmlRenders: MessageView["htmlRenders"], text = "") {
      const next = keepFrames(shown, reply(htmlRenders, text));
      if (next !== shown) shown.replaceWith(next);
      shown = next;
      await settled();
    },
    cards: () => [...shown.querySelectorAll<HTMLElement>(".chat-html-render")],
    frames: () => [...shown.querySelectorAll<HTMLIFrameElement>("iframe.component-frame")],
  };
}

const size = (frame: HTMLIFrameElement, height: number) =>
  window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { ccb: "size", height } }));

it("marks a draft as still being checked with an icon, and offers none of the card's actions", async () => {
  const page = chat();
  await settled();
  const [card] = page.cards();
  const mark = card!.querySelector<HTMLElement>(".html-draft-mark");
  expect(mark?.title).toBeTruthy();
  expect(mark?.textContent).toBe("");
  expect(card!.querySelector(".md-plot-actions")).toBeNull();
});

it("keeps the draft's own frame when html_render takes it over, with the attached card's actions", async () => {
  const page = chat();
  await settled();
  const [card] = page.cards();
  const [frame] = page.frames();
  size(frame!, 300);
  await page.redraw([final], `Words\n\n<render id="${final.id}"/>`);
  expect(page.cards()).toEqual([card]);
  expect(page.frames()).toEqual([frame]);
  expect(card!.querySelector(".html-draft-mark")).toBeNull();
  expect(card!.querySelector(".md-plot-actions .chart-copy-id")).not.toBeNull();
  // The finished line names no slot any more; the card stays all the same.
  await page.redraw([{ id: final.id, title: final.title }], `Words\n\n<render id="${final.id}"/>`);
  expect(page.cards()).toEqual([card]);
  expect(page.frames()).toEqual([frame]);
});

it("draws a changed version behind the shown one and swaps once it has a size", async () => {
  vi.useFakeTimers();
  const page = chat();
  await settled();
  const [card] = page.cards();
  const [old] = page.frames();
  size(old!, 300);
  await page.redraw([{ ...draft, id: "c".repeat(64) }]);
  expect(page.cards()).toEqual([card]);
  const [shown, next] = page.frames();
  expect(shown).toBe(old);
  size(next!, 340);
  await vi.advanceTimersByTimeAsync(300);
  expect(page.frames()).toEqual([next]);
  expect(next!.style.height).toBe("340px");
});

it("keeps two drafts apart and drops the one that is gone", async () => {
  const page = chat();
  const other = { id: "c".repeat(64), title: "other", slot: "p2", draft: true };
  await page.redraw([draft, other]);
  expect(page.cards()).toHaveLength(2);
  const [, second] = page.cards();
  await page.redraw([other]);
  expect(page.cards()).toEqual([second]);
});
