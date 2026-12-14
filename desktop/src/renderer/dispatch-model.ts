import { SUBAGENT_ROW_PROMPT_CHARS, type BotView, type SubagentRowView } from "../contract";
import { workerRowsOf } from "./worker-panel";

export interface ReportedFields {
  plan?: string;
  module?: string;
  task?: string;
  next?: string;
  phase?: string;
  blocker?: string;
  progress?: string;
  queue?: "review" | "integration";
  checks: { text: string; done: boolean }[];
}

// Only explicit fields and checklist lines in the assignment/report. No keyword classification
// of ordinary sentences, file names, engine preferences or the coordinator's current phase.
export function reportedFields(text: string): ReportedFields {
  const fields: ReportedFields = { checks: [] };
  for (const line of text.split(/\r?\n/)) {
    const check = /^\s*[-*]\s+\[([ xX])\]\s+(.+)/.exec(line);
    if (check && fields.checks.length < 40) fields.checks.push({ text: check[2].trim(), done: check[1] !== " " });
    const match = /^\s*(?:[-*]\s+)?([^:：]{1,24})[:：]\s*(.+)/.exec(line);
    if (!match) continue;
    const value = match[2].trim();
    if (!value) continue;
    switch (match[1].trim().toLowerCase()) {
      case "plan": case "開發計畫": fields.plan = value; break;
      case "module": case "模組": fields.module = value; break;
      case "task": case "任務": fields.task = value; break;
      case "next": case "next step": case "下一步": fields.next = value; break;
      case "phase": case "階段": fields.phase = value; break;
      case "blocker": case "阻礙": case "阻塞": fields.blocker = value; break;
      case "progress": case "進度": fields.progress = value; break;
      case "queue": case "隊列":
        if (/^(review|審查)$/i.test(value)) fields.queue = "review";
        if (/^(integration|整合)$/i.test(value)) fields.queue = "integration";
    }
  }
  return fields;
}

export type TaskStatus = SubagentRowView["status"] | "waiting";
export interface DispatchTask {
  key: string;
  path: string[];
  project: BotView;
  owner: BotView;
  row: SubagentRowView;
  status: TaskStatus;
  title: string;
  fields: ReportedFields;
}

export interface Branch {
  key: string;
  label: string;
  kind: "project" | "group" | "module" | "task";
  count: number;
  children: Branch[];
}

export function buildDispatch(bots: BotView[]) {
  const byId = new Map(bots.map(bot => [bot.id, bot]));
  const projects: Branch[] = [];
  const tasks: DispatchTask[] = [];
  const nodes = new Map<string, Branch>();
  function branch(parent: Branch | null, kind: Branch["kind"], key: string, label: string) {
    const found = nodes.get(key);
    if (found) return found;
    const node: Branch = { key, label, kind, count: 0, children: [] };
    nodes.set(key, node);
    (parent?.children ?? projects).push(node);
    return node;
  }
  for (const owner of bots) {
    const project = (owner.parent && byId.get(owner.parent)) || owner;
    const root = branch(null, "project", project.id, project.name);
    for (const row of workerRowsOf(owner)) {
      // The last line of a clipped preview may end halfway through a field.
      const preview = row.prompt.length >= SUBAGENT_ROW_PROMPT_CHARS ? row.prompt.slice(0, row.prompt.lastIndexOf("\n") + 1) : row.prompt;
      const fields = reportedFields(preview);
      const name = row.group?.title || fields.plan || "";
      // One job can have many prompts. Plan text is a fallback only for rows without a job ID.
      const groupKey = row.group?.id?.trim() ? ["group", owner.id, "id", row.group.id] : ["group", owner.id, "plan", fields.plan];
      const group = branch(root, "group", JSON.stringify(groupKey),
        owner !== project ? [owner.name, name].filter(Boolean).join(" · ") : name);
      const module = branch(group, "module", JSON.stringify([group.key, fields.module]), fields.module ?? "");
      const title = fields.task || row.prompt.trim().split("\n")[0]?.trim() || row.title;
      const key = JSON.stringify(["task", owner.id, row.id]);
      const leaf = branch(module, "task", key, title);
      const path = [root, group, module, leaf].map(node => { node.count++; return node.key; });
      const status = row.status === "running" && (row.waitingOn || row.waitingForNetwork) ? "waiting" : row.status;
      tasks.push({ project, owner, row, status, fields, title, key, path });
    }
  }
  tasks.sort((a, b) => Number(b.row.status === "running") - Number(a.row.status === "running")
    || (b.row.endedAt ?? b.row.startedAt) - (a.row.endedAt ?? a.row.startedAt));
  return { tasks, projects, nodes };
}

export interface TaskFilter {
  path?: string;
  status?: string;
  engine?: string;
  search?: string;
}

export function filterTasks(tasks: DispatchTask[], filter: TaskFilter) {
  const words = filter.search?.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return tasks.filter(({ status, row, path, owner, project, fields }) => {
    if (filter.path && !path.includes(filter.path)) return false;
    if (filter.status && filter.status !== status) return false;
    if (filter.engine && (row.workerEngine ?? "unknown") !== filter.engine) return false;
    if (!words?.length) return true;
    const text = [row.id, row.title, row.prompt, row.group?.title, row.workerModel, row.workerEngine, owner.name,
      project.name, row.host?.name, fields.module].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** BotView reports bot phase, not the number of OS processes or the number of worker slots. */
export function processCounts(bots: BotView[]) {
  const awake = bots.filter(bot => bot.phase === "awake");
  const active = awake.filter(bot => bot.working).length;
  return { active, idle: awake.length - active };
}
