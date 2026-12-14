// @vitest-environment jsdom
// The card a message waits behind for a model/effort restart (Web/src/restart-hold.ts): its ways out are icon buttons with a
// tooltip (docs/ui-design-rules.md UI-01), drawn in the app's inline-card frame; a pick is posted once; the core's labels match.
import { afterEach, expect, it } from "vitest";
import { sent } from "../../../Web/src/bridge";
import { botBody } from "../../../Web/src/message-body";
import { HOLD_RESTART_NOW as WEB_RESTART_NOW, HOLD_SEND_NOW as WEB_SEND_NOW, isRestartHold } from "../../../Web/src/restart-hold";
import type { MessageView } from "../../../Web/src/types";
import { HOLD_RESTART_NOW, HOLD_SEND_NOW } from "../../src/core/bot/restart";

afterEach(() => {
  document.body.replaceChildren();
  sent.length = 0;
});

const TEXT = "Model or effort change is waiting for active work to finish (Claude: background tasks). Your message is queued and is sent on Opus as soon as that work finishes.";

function notice(labels: string[], more: Partial<MessageView> = {}): MessageView {
  return {
    id: "hold-card", role: "notice", text: TEXT, stamp: null, avatar: null,
    choices: labels.map((label) => ({ label, detail: null, recommended: false, action: null })),
    chosen: null, answer: null, open: true, canIgnoreQuestion: true,
    attachments: null, replyTo: null, replyPreview: null, openable: false, ...more,
  } as MessageView;
}

function draw(message: MessageView): HTMLElement {
  const bubble = botBody(message, {}, "bot");
  document.body.append(bubble);
  return bubble;
}

it("names the ways out as the core does", () => {
  expect([WEB_RESTART_NOW, WEB_SEND_NOW]).toEqual([HOLD_RESTART_NOW, HOLD_SEND_NOW]);
});

it("draws the hold as a waiting card with two icon buttons and its text, no Other line and no Ignore", () => {
  const bubble = draw(notice([HOLD_RESTART_NOW, HOLD_SEND_NOW]));
  const card = bubble.querySelector<HTMLElement>('.ic-card[data-card="restart-hold"]')!;
  expect(card).not.toBeNull();
  expect(card.dataset.state).toBe("pending");
  expect(card.querySelector(".ic-body")!.textContent).toContain("waiting for active work");
  const buttons = [...card.querySelectorAll<HTMLButtonElement>(".ic-foot button")];
  expect(buttons).toHaveLength(2);
  // Icons, not words: each a square button with its svg, its name in a tooltip and for screen readers.
  for (const button of buttons) {
    expect(button.classList.contains("square")).toBe(true);
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.textContent!.trim()).toBe("");
    expect(button.title).not.toBe("");
    expect(button.getAttribute("aria-label")).toBe(button.title);
    expect(button.disabled).toBe(false);
  }
  expect(buttons[0]!.title).toMatch(/restart now/i);
  expect(buttons[1]!.title).toMatch(/current settings/i);
  expect(bubble.querySelector(".question-other, .choices, .question-ignore")).toBeNull();
});

it("posts one pick for a double tap and locks both buttons", () => {
  const bubble = draw(notice([HOLD_RESTART_NOW, HOLD_SEND_NOW]));
  const [restart, current] = [...bubble.querySelectorAll<HTMLButtonElement>(".ic-foot button")];
  current!.click();
  current!.click();
  restart!.click();
  expect(sent).toEqual([{ type: "choose", messageID: "hold-card", index: 1 }]);
  expect(restart!.disabled && current!.disabled).toBe(true);
});

it("a folder move's card has only the restart", () => {
  const bubble = draw(notice([HOLD_RESTART_NOW]));
  const buttons = [...bubble.querySelectorAll<HTMLButtonElement>('.ic-card[data-card="restart-hold"] .ic-foot button')];
  expect(buttons).toHaveLength(1);
  buttons[0]!.click();
  expect(sent).toEqual([{ type: "choose", messageID: "hold-card", index: 0 }]);
});

it("an answered card shows its buttons disabled and posts nothing", () => {
  const bubble = draw(notice([HOLD_RESTART_NOW, HOLD_SEND_NOW], { open: false, chosen: 0 }));
  const card = bubble.querySelector<HTMLElement>('.ic-card[data-card="restart-hold"]')!;
  expect(card.dataset.state).toBe("idle");
  for (const button of card.querySelectorAll<HTMLButtonElement>(".ic-foot button")) { expect(button.disabled).toBe(true); button.click(); }
  expect(sent).toEqual([]);
});

it("other notices with choices keep their own look", () => {
  expect(isRestartHold(notice(["Install", "Don't install"]))).toBe(false);
  expect(isRestartHold(notice([HOLD_SEND_NOW, HOLD_RESTART_NOW]))).toBe(false);
  expect(isRestartHold(notice([HOLD_RESTART_NOW, HOLD_SEND_NOW], { role: "bot" }))).toBe(false);
  const bubble = draw(notice(["Send the waiting messages"]));
  expect(bubble.querySelector('[data-card="restart-hold"]')).toBeNull();
});
