import { expect, it } from "vitest";
import type { BotView, SubagentRowView } from "../../src/contract";
import { buildDispatch, filterTasks, reportedFields, processCounts } from "../../src/renderer/dispatch-model";

const row = (id: string, extra: Partial<SubagentRowView> = {}): SubagentRowView => ({
  id, title: id, prompt: "Do it", status: "running", startedAt: 20, endedAt: null, unsettledAt: null,
  settled: false, head: "claude", group: { id: "g:core", title: "Core" }, ...extra,
});
const owner = (id: string, subagentRows: SubagentRowView[], parent?: string) =>
  ({ id, parent, name: id, subagentRows, working: false, phase: "awake" } as BotView);

it("keeps all fifteen tasks, separates owner-scoped groups, and filters only reported engines", () => {
  const list = Array.from({ length: 14 }, (_, index) => row(String(index)));
  const moved = row("1", { workerEngine: "agy", workerModel: "runtime", waitingForNetwork: true,
    prompt: "Module: Search\nNext: check index", host: { botId: "elsewhere", name: "Remote" } });
  const { tasks, projects } = buildDispatch([
    owner("constructor", [...list, row("sub", { subBot: "child" })]), owner("child", [moved], "constructor"),
  ]);
  expect(tasks).toHaveLength(15);
  expect(new Set(tasks.map(task => task.key)).size).toBe(15);
  expect(projects[0]!.children).toHaveLength(2);
  expect(projects[0]!.count).toBe(15);
  expect(filterTasks(tasks, { engine: "claude" })).toEqual([]);
  expect(filterTasks(tasks, { engine: "agy", status: "waiting", search: "runtime search" }).map(t => t.row)).toEqual([moved]);
  expect(filterTasks(tasks, { path: projects[0]!.children[0]!.key })).toHaveLength(14);
  expect(filterTasks(tasks, { engine: "unknown" })).toHaveLength(14);
});

it("does not infer evidence from prose, status or the owning head", () => {
  const fields = reportedFields("Review the merge, waiting maybe.\n階段：本機驗證\n- [x] smoke\n- [ ] merge");
  expect(fields).toMatchObject({ phase: "本機驗證", checks: [{ done: true, text: "smoke" }, { done: false, text: "merge" }] });
  expect(fields.queue).toBeUndefined();
  expect(fields.module).toBeUndefined();
  const bots = [owner("p", [row("1", { status: "failed" })]), { ...owner("s", []), phase: "asleep" as const }];
  expect(processCounts(bots)).toEqual({ active: 0, idle: 1 });
  expect(buildDispatch(bots).tasks[0]!.status).toBe("failed");
});

it("uses owner and group ID before plan text and separates plans without an ID", () => {
  const { projects, tasks } = buildDispatch([owner("p", [
    row("1", { prompt: "Plan: One" }), row("2", { prompt: "Plan: Two" }),
    row("3", { group: { id: "g:other", title: "Core" }, prompt: "Plan: One" }),
    row("4", { group: undefined, prompt: "Plan: One" }), row("5", { group: undefined, prompt: "Plan: Two" }),
  ])]);
  expect(projects[0].children.map(group => group.count)).toEqual([2, 1, 1, 1]);
  expect(filterTasks(tasks, { path: projects[0].children[0].key }).map(task => task.row.id)).toEqual(["1", "2"]);
});
