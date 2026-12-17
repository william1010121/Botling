// The research tickets' report writer gets Chat's visual mode (user decision 2026-12-15): the same guidance, word for word from the
// shared sentences in prompt-arch/words.ts, in the tickets skill it reads, and html_preview to check each card as it draws it
// (registry.ts worker form, workers.ts `workerPreview`; the file containment is in chat-html-file.test.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GRAPHIC_REPLY_RULE, GRAPHIC_REPORT_RULE } from "../../src/core/prompt-arch/words";
import { workerAppTools } from "../../src/core/app-tools/registry";
import { desktop } from "../helpers";
import { REPORT_WRITER_GROUP } from "../../src/contract/research-tickets";

const skill = readFileSync(join(desktop, "builtin-plugins/botling.tickets/skills/research-tickets/SKILL.md"), "utf8");
const sentences = (text: string) => text.split(/(?<=\.) /);

/** The skill's `## NAME` section. */
const section = (name: string) => skill.split(/^## /m).find(part => part.startsWith(`${name}\n`)) ?? "";

it("the tickets skill gives the report writer the report's visual mode word for word", () => {
  expect(section("Report writer").replace(/\s+/g, " ")).toContain(GRAPHIC_REPORT_RULE);
  // Research workers leave data; only the writer writes the report and its cards, and the coordinator names the writer by group.
  expect(section("Research worker")).not.toContain("Drawn as Chat's visual replies");
  expect(section("Research worker")).toContain(".bot/tickets/T-07/data/");
  expect(section("Project coordinator")).toContain(`group: "${REPORT_WRITER_GROUP}"`);
});

it("the report's visual mode is Chat's, less what a report card cannot do (CS-18)", () => {
  const chat = sentences(GRAPHIC_REPLY_RULE);
  // Shared: the free form, the theme colours and the copyable code.
  for (const shared of ["Design layout and style freely to fit the content.",
    "Take colors from the theme variables so each card reads in both light and dark; never hard-code a page background."]) {
    expect(chat).toContain(shared);
    expect(sentences(GRAPHIC_REPORT_RULE)).toContain(shared);
  }
  expect(GRAPHIC_REPLY_RULE).toContain("rather than Markdown tables, even when a table would do; a table inside a card is fine.");
  expect(GRAPHIC_REPORT_RULE).toContain("rather than Markdown tables, even when a table would do; a table inside a card is fine.");
  expect(GRAPHIC_REPORT_RULE).toContain("keep code and commands in text so they can be copied.");
  // A worker attaches nothing to a reply and asks the user nothing; a report card drops scripts.
  for (const chatOnly of ["html_render", "<choices>", '<render id="ID"/>', "For this reply only"]) {
    expect(GRAPHIC_REPORT_RULE).not.toContain(chatOnly);
  }
  expect(GRAPHIC_REPORT_RULE).toContain('<render file="cards/NAME.html"/>');
  expect(GRAPHIC_REPORT_RULE).toContain("report --preview");
  // html_preview is named only with "when available": a satellite's worker does not have it.
  expect(GRAPHIC_REPORT_RULE).toContain("When html_preview is available");
});

it("a visual reply may draw the content's shape, not only set text in boxes (user decision 2026-12-17)", () => {
  // The 期末考 bot drew 15 of 22 first-pass cards as styled text boxes with no SVG: the rule only offered cards in place of
  // tables and never said a card can draw the thing itself (a layout, steps, what maps to what).
  expect(GRAPHIC_REPLY_RULE).toContain("where the content has a shape (a layout, steps, what maps to what) draw that shape rather than setting text in boxes");
  // Said once, in words only: no example or layout recipe (an example makes every card look the same).
  expect(GRAPHIC_REPLY_RULE.split("draw that shape").length).toBe(2);
  expect(GRAPHIC_REPLY_RULE).not.toMatch(/<svg|for example|e\.g\./i);
});

it("every engine's worker has the html_preview the skill names", () => {
  for (const engine of ["claude", "codex", "agy"] as const) {
    expect(workerAppTools(engine).map(tool => tool.name)).toContain("html_preview");
  }
});
