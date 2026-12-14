// @vitest-environment jsdom
// The watched worker's header (Web/src/subagent.ts): an interrupted run with a saved session (`resumeRun`, the core's
// word, whatever the engine) gets a Resume icon that asks for exactly that run; no other state shows one.
import { beforeEach, expect, it } from "vitest";
import { sent } from "../../../Web/src/bridge";
import { fillSubagentBar } from "../../../Web/src/subagent";
import type { SubagentHeaderView } from "../../../Web/src/types";

// jsdom has no ResizeObserver; the speed element may follow sizes with one.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const bar = document.createElement("div");
const header = (over: Partial<SubagentHeaderView>): SubagentHeaderView =>
  ({ id: "task-1", title: "Resume fixture", owner: "Main", status: "stopped", type: "agy-worker", engine: "agy", model: null, ...over });

beforeEach(() => { sent.length = 0; bar.replaceChildren(); });

it.each(["agy", "codex", "claude"])("a %s worker's interrupted run with a saved session has a Resume icon for exactly that run", (engine) => {
  fillSubagentBar(bar, header({ engine, type: `${engine}-worker`, resumeRun: 3 }));
  const resume = bar.querySelector<HTMLButtonElement>("button.resume-worker")!;
  expect(resume.querySelector("svg")).not.toBeNull();
  expect(resume.textContent).toBe("");
  expect(resume.getAttribute("aria-label")).toBe("Resume");
  expect(resume.title).toBe("Resume");
  expect(bar.querySelector(".meta")?.textContent).not.toContain("watch only");
  resume.click();
  expect(sent.filter((action) => action.type === "resumeWorker")).toEqual([{ type: "resumeWorker", id: "task-1", run: 3 }]);
});

it("no Resume while it runs, or when the core gives no resumable run", () => {
  for (const over of [{ status: "running", resumeRun: 3 }, { resumeRun: null }, {}] as Partial<SubagentHeaderView>[]) {
    fillSubagentBar(bar, header(over));
    expect(bar.querySelector(".resume-worker")).toBeNull();
    expect(bar.querySelector(".meta")?.textContent).toContain("watch only");
  }
});
