// @vitest-environment jsdom
// Reproduction (2026-11-21, the user on socrate: "現在的卡面好像都變成只有最左邊有東西。其他地方都是空白的。所以我覺得也許卡片本身可以並排"):
// the to-do card was one worker card with four `inline-report-block` checklists (① 期限 2, ② 等你決定 8, ③ 還沒做 5, ④ 進行中 2).
// Each `<show>` is drawn as its own full-width frame, one under the other (Web/src/message-body.ts `appendWide` appends every
// component straight into the card's body, a plain block), so on a wide chat four short lists became one tall column with the
// labels at the left edge, the status words at the right edge and the middle empty. The card worker is told to end with "one
// <show> for each" figure (CARD_CHART_RULE) and the head's own example asks for "兩張柱狀圖並排" (side by side), but the chat has
// no way to put two figures beside each other. This test fails until several figures in one card share a container that can
// lay them out side by side (and wrap on a narrow chat).
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { messageElement } from "../../../Web/src/messages";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import type { MessageView } from "../../../Web/src/types";
import { parseCssRules } from "../helpers/css-rules";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const message = (extra: Partial<MessageView> = {}): MessageView => ({
  id: "todo", role: "bot", text: "我把待辦整理成一張卡。", stamp: null, avatar: null, choices: null, chosen: null, answer: null, open: false,
  display: null, attachments: null, replyTo: null, replyPreview: null, openable: false, ...extra,
});
const checklist = (title: string, n: number) => JSON.stringify({ type: "checklist", title, bar: "none", items: Array.from({ length: n }, (_, i) => ({ label: `item ${i + 1}`, status: "pending" })) });
const info = { template: "<p></p>", version: 0, working: false, updated: false, hasPrevious: false };
const components = Object.fromEntries(["inline-report-block", "flowchart", "gantt-chart", "stable-diffusion"].map((name) => [name, info])) as never;
const frameCss = readFileSync(join(__dirname, "../../src/renderer/chat-frame/frame.css"), "utf8");

beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.body.className = "";
  const style = document.createElement("style");
  // The desktop chat page: Web's chat.css, then what the desktop adds (no width cap on the transcript).
  style.textContent = `${readChatCss()}\n${frameCss}`;
  document.head.append(style);
});

const fourChecklists = [checklist("① 期限 · 2 件", 2), checklist("② 等你決定 · 8 件", 8), checklist("③ 還沒做 · 5 件", 5), checklist("④ 進行中 · 2 件", 2)]
  .map((data) => ({ name: "inline-report-block", data, at: null }));

describe("several figures in one reply", () => {

  it("share one container that can lay them side by side", () => {
    const row = messageElement(message({ displays: fourChecklists }), components);
    document.body.append(row);
    const figures = [...row.querySelectorAll<HTMLElement>(".bubble .component")];
    expect(figures).toHaveLength(4);
    const holders = new Set(figures.map((figure) => figure.parentElement));
    expect(holders.size, "all four figures in one container").toBe(1);
    const holder = getComputedStyle([...holders][0]!);
    const sideBySide = holder.display === "grid" || holder.display === "inline-grid"
      || ((holder.display === "flex" || holder.display === "inline-flex") && holder.flexWrap === "wrap" && !holder.flexDirection.startsWith("column"));
    expect(sideBySide, `the figures' container is display:${holder.display} (flex-wrap ${holder.flexWrap}, direction ${holder.flexDirection}): they can only stack`).toBe(true);
  });

  it("a reply with one figure keeps it as wide as the reply (one figure is not squeezed into a column)", () => {
    const row = messageElement(message({ displays: fourChecklists.slice(0, 1) }), components);
    document.body.append(row);
    const figure = row.querySelector<HTMLElement>(".bubble .component")!;
    expect(figure).not.toBeNull();
    expect(getComputedStyle(figure).maxWidth === "" || getComputedStyle(figure).maxWidth === "none").toBe(true);
    // Nothing wraps it: it is a child of the bubble as it was, not a one-cell grid.
    expect(figure.parentElement!.classList.contains("bubble")).toBe(true);
    expect(row.querySelector(".figure-grid")).toBeNull();
  });
});

const sheetRules = parseCssRules(`${readChatCss()}\n${frameCss}`);
/** The declarations of the rule(s) whose selector list has exactly `selector` (outside `@media`), as one text. */
const ruleOf = (selector: string): string => sheetRules.filter((rule) => rule.media === "" && rule.selectors.includes(selector))
  .map((rule) => [...rule.decls].map(([k, v]) => `${k}: ${v}`).join("; ")).join("; ");

describe("the grid they share", () => {
  const show = (name: string, data = checklist("x", 1)) => ({ name, data, at: null });
  const many = (names: string[]) => names.map((name) => show(name));

  it("is an auto-fit grid with a 340px column minimum (empty tracks collapse: two figures share the row, one fills it), and each figure grows to its own height (align-items: start)", () => {
    const rule = ruleOf(".figure-grid");
    expect(rule).toMatch(/display:\s*grid/);
    expect(rule).toMatch(/grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*340px\),\s*1fr\)\)/);
    expect(rule).not.toMatch(/auto-fill/);
    expect(rule).toMatch(/align-items:\s*start/);
    expect(rule).toMatch(/gap:\s*var\(--chat-inset\)|gap:\s*12px/);
  });

  it("is one column below 480px (the phone rule, as the chat's other phone rules)", () => {
    const phone = sheetRules.filter((rule) => rule.media !== "" && /^@media \((?:width\s*<\s*480px|max-width:\s*480px)\)$/.test(rule.media) && rule.selectors.includes(".figure-grid"));
    expect(phone.length).toBeGreaterThan(0);
    expect(phone.at(-1)!.decls.get("grid-template-columns")).toMatch(/^(?:minmax\(0,\s*1fr\)|1fr)$/);
  });

  it("a figure of a wide kind (flowchart, gantt, table, roadmap) takes a whole row of the grid; a plain figure does not", () => {
    const row = messageElement(message({ displays: many(["inline-report-block", "flowchart", "inline-report-block", "gantt-chart", "inline-report-block"]) }), components);
    document.body.append(row);
    const grid = row.querySelector<HTMLElement>(".bubble > .figure-grid")!;
    expect(grid).not.toBeNull();
    const cells = [...grid.children] as HTMLElement[];
    expect(cells).toHaveLength(5);
    expect(cells.map((cell) => cell.classList.contains("figure-wide"))).toEqual([false, true, false, true, false]);
    expect(ruleOf(".figure-grid > .figure-wide")).toMatch(/grid-column:\s*1\s*\/\s*-1/);
    // Only a table, flowchart, gantt chart or roadmap is wide: a name that merely contains such a letter run is not.
    const other = messageElement(message({ displays: many(["stable-diffusion", "inline-report-block"]) }), components);
    document.body.append(other);
    expect(other.querySelector(".figure-wide")).toBeNull();
  });

  it("consecutive figures in a reply (no text between) share a grid; text between them keeps them apart, and a lone figure stays as it was", () => {
    const together = messageElement(message({ text: "兩張圖。", displays: many(["inline-report-block", "inline-report-block"]) }), components);
    document.body.append(together);
    expect(together.querySelectorAll(".bubble > .figure-grid > .component")).toHaveLength(2);
    const apart = messageElement(message({
      text: "甲乙", displays: [{ ...show("inline-report-block"), at: 1 }, { ...show("inline-report-block"), at: 1 }, { ...show("inline-report-block"), at: 2 }],
    }), components);
    document.body.append(apart);
    // Two at the same place share a grid, the one after the second piece of text stands alone.
    expect(apart.querySelectorAll(".figure-grid")).toHaveLength(1);
    expect(apart.querySelectorAll(".figure-grid > .component")).toHaveLength(2);
    expect(apart.querySelectorAll(".bubble > .component")).toHaveLength(1);
  });

  it("the checklist grid of a markdown reply is auto-fit too (two cards share the row, one fills it)", () => {
    const rule = ruleOf(".md-checklist-grid");
    expect(rule).toMatch(/grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*280px\),\s*1fr\)\)/);
    expect(rule).not.toMatch(/auto-fill/);
  });

  it("auto-fit does not fight gridFigures: a wide figure still spans every track (1 / -1) and a lone figure is never put in a grid", () => {
    expect(ruleOf(".figure-grid > .figure-wide")).toMatch(/grid-column:\s*1\s*\/\s*-1/);
    const two = messageElement(message({ displays: many(["inline-report-block", "inline-report-block"]) }), components);
    document.body.append(two);
    // Two plain figures: one grid, no figure takes a whole row, so auto-fit shares the row between them.
    expect(two.querySelectorAll(".bubble > .figure-grid > .figure:not(.figure-wide)")).toHaveLength(2);
    const lone = messageElement(message({ displays: many(["inline-report-block"]) }), components);
    document.body.append(lone);
    expect(lone.querySelector(".figure-grid")).toBeNull();
  });

  it("every figure carries `.figure`, the hook `gridFigures` lays out", () => {
    const row = messageElement(message({ displays: fourChecklists }), components);
    document.body.append(row);
    expect(row.querySelectorAll(".figure-grid > .figure.component")).toHaveLength(4);
    const lone = messageElement(message({ displays: many(["inline-report-block"]) }), components);
    expect(lone.querySelector(".bubble > .figure.component")).not.toBeNull();
  });

  it("a plugin's own component keeps its place: it is no figure and two of them in a row are not put in a grid", async () => {
    const { extensions } = await import("../../../Web/src/messages");
    extensions.components.set("plug-in-part", { plugin: "t", render: (root: HTMLElement) => { root.textContent = "mine"; } });
    try {
      const row = messageElement(message({ text: "", displays: many(["plug-in-part", "plug-in-part"]) }), components);
      document.body.append(row);
      expect(row.querySelectorAll(".plugin-component")).toHaveLength(2);
      expect(row.querySelector(".figure")).toBeNull();
      expect(row.querySelector(".figure-grid")).toBeNull();
    } finally {
      extensions.components.delete("plug-in-part");
    }
  });

  it("a hover bar stays with its own figure: each cell in a reply grid is that figure's `.pin-holder` with its bar", async () => {
    const { extensions } = await import("../../../Web/src/messages");
    const bar = { plugin: "t", make: () => { const b = document.createElement("div"); b.className = "pin-bar"; return b; } };
    extensions.cardBars.push(bar);
    try {
      const reply = messageElement(message({ text: "", displays: many(["inline-report-block", "inline-report-block"]) }), components);
      document.body.append(reply);
      const cells = [...reply.querySelectorAll<HTMLElement>(".figure-grid > *")];
      expect(cells).toHaveLength(2);
      for (const cell of cells) {
        expect(cell.classList.contains("pin-holder")).toBe(true);
        expect(cell.classList.contains("figure")).toBe(true);
        expect(cell.querySelectorAll(":scope > .pin-bar")).toHaveLength(1);
        expect(cell.querySelectorAll(":scope > .component")).toHaveLength(1);
      }
    } finally {
      extensions.cardBars.splice(extensions.cardBars.indexOf(bar), 1);
    }
  });
});
