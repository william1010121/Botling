// The research-ticket worker gets Chat's visual mode (user decision 2026-12-15): the same guidance, word for word from the
// shared sentences in prompt-arch/words.ts, in the tickets skill it reads, and html_preview to check each card as it draws it
// (registry.ts worker form, workers.ts `workerPreview`; the file containment is in chat-html-file.test.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GRAPHIC_REPLY_RULE, GRAPHIC_REPORT_RULE } from "../../src/core/prompt-arch/words";
import { workerAppTools } from "../../src/core/app-tools/registry";
import { desktop } from "../helpers";

const skill = readFileSync(join(desktop, "builtin-plugins/botling.tickets/skills/research-tickets/SKILL.md"), "utf8");
const sentences = (text: string) => text.split(/(?<=[.;]) /);

it("the tickets skill carries the report's visual mode word for word", () => {
  expect(skill.replace(/\s+/g, " ")).toContain(GRAPHIC_REPORT_RULE);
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
  // A worker attaches nothing to a reply, asks the user nothing, and a report card drops the kit and scripts.
  for (const chatOnly of ["html_render", "<choices>", "botling-kit.css", '<render id="ID"/>', "For this reply only"]) {
    expect(GRAPHIC_REPORT_RULE).not.toContain(chatOnly);
  }
  expect(GRAPHIC_REPORT_RULE).toContain('<render file="cards/NAME.html"/>');
  expect(GRAPHIC_REPORT_RULE).toContain("report --preview");
  // html_preview is named only with "when available": a satellite's worker does not have it.
  expect(GRAPHIC_REPORT_RULE).toContain("When html_preview is available");
});

it("every engine's worker has the html_preview the skill names", () => {
  for (const engine of ["claude", "codex", "agy"] as const) {
    expect(workerAppTools(engine).map(tool => tool.name)).toContain("html_preview");
  }
});
