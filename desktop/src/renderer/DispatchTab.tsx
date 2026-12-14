import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotView, SubagentView } from "../contract";
import { filesChanged } from "../contract/files-changed";
import type { Client } from "./client";
import type { WorkspaceView } from "./store";
import type { DispatchMemory } from "./app/use-dispatch-tab";
import { buildDispatch, filterTasks, reportedFields, type Branch, type DispatchTask, type TaskFilter } from "./dispatch-model";
import { DispatchSummary } from "./DispatchSummary";
import { EngineMark, engineNames } from "./engine-mark";
import { Icon } from "./icons";
import { clock } from "./worker-panel";

const states = {
  running: ["Running", "執行中"], waiting: ["Waiting", "等待"], completed: ["Completed", "完成"],
  failed: ["Failed", "失敗"], stopped: ["Stopped", "停止"],
};

function obstruction(task: DispatchTask, zh: boolean) {
  const { row } = task;
  return (row.status === "running" && (row.waitingOn?.title || (row.waitingForNetwork && (zh ? "等待網路" : "Waiting for network"))))
    || task.fields.blocker;
}

function Detail({ task, client, zh }: { task: DispatchTask; client: Client; zh: boolean }) {
  const { row, owner } = task;
  const [detail, setDetail] = useState<SubagentView | null>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setDetail(undefined);
    const timer = setTimeout(() => {
      active = false;
      controller.abort();
      setDetail(null);
    }, 10_000);
    void client.request({ type: "subagent.view", botId: owner.id, subagentId: row.id }, { signal: controller.signal })
      .then(({ subagent }) => { if (active) setDetail(subagent?.id === row.id ? subagent : null); })
      .catch(() => { if (active) setDetail(null); })
      .finally(() => clearTimeout(timer));
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [client, owner.id, row.id, row.status, row.endedAt, attempt]);
  const missing = zh ? "未回報" : "Unreported";
  const brief = reportedFields(detail?.prompt ?? "");
  const report = reportedFields(detail?.result ?? "");
  const checks = report.checks.length ? report.checks : brief.checks;
  const files = filesChanged(detail?.steps ?? []);
  const latest = detail?.steps.findLast(step => !step.queued && step.kind !== "message" && step.title.trim());
  return <div className="dispatch-detail">
    {detail === undefined && <small role="status">{zh ? "讀取任務…" : "Loading task…"}</small>}
    {detail === null && <button type="button" onClick={() => retry(n => n + 1)}>{zh ? "無法讀取，重試" : "Could not load. Retry"}</button>}
    <dl>
      <dt>{zh ? "負責人" : "Worker"}</dt><dd>{owner.name} / {row.title} · {row.id}{row.host && " · " + row.host.name}</dd>
      <dt>{zh ? "引擎" : "Engine"}</dt><dd>{row.workerEngine ? engineNames[row.workerEngine] : missing}</dd>
      <dt>{zh ? "模型" : "Model"}</dt><dd>{row.workerModel || missing} {detail?.runtime?.reasoningEffort}</dd>
      <dt>{zh ? "模組" : "Module"}</dt><dd>{report.module || brief.module || task.fields.module || missing}</dd>
      <dt>{zh ? "階段" : "Phase"}</dt><dd>{report.phase || brief.phase || task.fields.phase || missing}</dd>
      <dt>{zh ? "阻礙" : "Blocker"}</dt><dd>{detail?.waitingOn?.title || report.blocker || obstruction(task, zh) || missing}</dd>
      <dt>{zh ? "最近進度" : "Latest"}</dt><dd>{report.progress || detail?.result || latest?.title || task.fields.progress || missing}</dd>
      <dt>{zh ? "下一步" : "Next"}</dt><dd>{report.next || brief.next || task.fields.next || missing}</dd>
      <dt>{zh ? "修改範圍" : "Changes"}</dt><dd>{files.length ? files.map(file => <div key={file}>{file}</div>) : missing}</dd>
      <dt>{zh ? "驗收清單" : "Checks"}</dt><dd>{checks.length ? checks.map((item, i) =>
        <div key={i}>{item.done ? "☑" : "☐"} {item.text}</div>) : missing}</dd>
      <dt>{zh ? "任務內容" : "Assignment"}</dt><dd>{detail?.prompt || row.prompt || missing}</dd>
    </dl>
  </div>;
}

function Queue({ tasks, scope, view, zh }: { tasks: DispatchTask[]; scope: BotView[]; view: WorkspaceView; zh: boolean }) {
  const review = scope.filter(bot => bot.workflow?.review?.state === "pending" && bot.workflow.endedAt == null).map(bot => bot.name);
  const chat = view.chat;
  if (chat && scope.some(bot => bot.id === chat.botId)) {
    for (const handoff of chat.heads?.handoffs ?? []) {
      if (handoff.kind === "review" && (handoff.state === "running" || handoff.state === "waiting")) review.push(handoff.task);
    }
  }
  const integration: string[] = [];
  for (const task of tasks) {
    if (task.row.status !== "running") continue;
    if (task.fields.queue === "review") review.push(task.row.title);
    if (task.fields.queue === "integration") integration.push(task.row.title);
  }
  const missing = zh ? "未回報" : "Unreported";
  return <footer>
    {view.coreSwap === "updating" && <strong className="dispatch-warn">{zh ? "先前快照" : "Previous snapshot"}</strong>}
    <span><b>{zh ? "審查隊列" : "Review queue"}</b> {review.join(" · ") || missing}</span>
    <span><b>{zh ? "整合隊列" : "Integration queue"}</b> {integration.join(" · ") || missing}</span>
  </footer>;
}

export function DispatchTab({ client, view, root, memory, open, close }: {
  client: Client; view: WorkspaceView; root?: string; memory: DispatchMemory; close: () => void;
  open: (root?: string, node?: Branch) => void;
}) {
  const zh = view.settings?.effectiveLanguage === "zh-Hant";
  const missing = zh ? "未回報" : "Unreported";
  const name = zh ? "資源調度" : "Resource dispatch";
  const stale = view.coreSwap === "updating";
  const model = useMemo(() => buildDispatch(view.bots), [view.bots]);
  const [filter, setFilter] = useState(memory.filter);
  const [folded, setFolded] = useState(memory.folded);
  const [expanded, setExpanded] = useState(memory.expanded);
  const [drawer, setDrawer] = useState(false);
  const [treeSearch, setTreeSearch] = useState(memory.treeSearch ?? "");
  // Restore before committing the new scope so the old detail cannot load in it.
  // Keep the summary mounted across switches: it owns the sampling clocks.
  const [previous, setPrevious] = useState(memory);
  if (previous !== memory) {
    setPrevious(memory);
    setFilter(memory.filter);
    setFolded(memory.folded);
    setExpanded(memory.expanded);
    setTreeSearch(memory.treeSearch ?? "");
    setDrawer(false);
  }
  const tree = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = memory.scroll;
    if (tree.current) tree.current.scrollTop = memory.treeScroll;
  }, [memory]);
  useLayoutEffect(() => {
    Object.assign(memory, { filter, folded, expanded, treeSearch });
  }, [memory, filter, folded, expanded, treeSearch]);
  const scope = root === undefined ? view.bots : view.bots.filter(bot => bot.id === root || bot.parent === root);
  const scoped = root === undefined ? model.tasks : model.tasks.filter(t => t.project.id === root);
  const selected = filter.path;
  const path = selected && scoped.some(task => task.path.includes(selected)) ? selected : root;
  const rows = filterTasks(scoped, { ...filter, path });
  const matches = useMemo(() => {
    if (!treeSearch.trim()) return null;
    const counts = new Map<string, number>();
    for (const task of filterTasks(model.tasks, { search: treeSearch })) {
      for (const key of task.path) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [model, treeSearch]);
  function change(patch: TaskFilter) {
    setFilter(before => ({ ...before, ...patch }));
    memory.scroll = 0;
    if (list.current) list.current.scrollTop = 0;
  }
  function select(projectId?: string, node?: Branch) {
    if (projectId !== root) {
      open(projectId, node);
      return;
    }
    change({ path: node?.key, ...(node?.kind === "task" ? { engine: "", status: "", search: "" } : {}) });
    if (node?.kind === "task") setExpanded(node.key);
    setDrawer(false);
  }
  function label(node: Branch) {
    return node.label || (node.kind === "module" ? (zh ? "模組未回報" : "Module unreported") : (zh ? "未分組" : "Ungrouped"));
  }
  function renderNode(node: Branch, depth: number, projectId: string): React.ReactNode {
    if (matches && !matches.has(node.key)) return null;
    const open = !folded.has(node.key);
    const title = label(node);
    return <Fragment key={node.key}>
      <div className="dispatch-node" data-selected={node.key === path} style={{ paddingInlineStart: 5 + depth * 12 }}>
        {node.children.length > 0 ? <button type="button" aria-expanded={open} title={title} aria-label={title}
          onClick={() => {
            const next = new Set(folded);
            if (open) next.add(node.key); else next.delete(node.key);
            setFolded(next);
          }}><Icon name="chevronLeft" size={11} /></button> : <Icon name={node.kind === "task" ? "doc" : "grid"} size={12} />}
        <button type="button" className="dispatch-label" title={title} aria-current={node.key === path ? "true" : undefined}
          onClick={() => select(projectId, node)}><span>{title}</span>{node.kind !== "task" && <small>{matches?.get(node.key) ?? node.count}</small>}</button>
      </div>
      {open && node.children.map(child => renderNode(child, depth + 1, projectId))}
    </Fragment>;
  }
  const treeTitle = zh ? "專案與任務" : "Projects and tasks";
  const search = zh ? "搜尋任務、Worker 或模型" : "Search tasks, workers or models";
  const all = zh ? "全部專案" : "All projects";
  const status = zh ? "所有狀態" : "All states";
  const engine = zh ? "所有引擎" : "All engines";
  const back = zh ? "返回原分頁" : "Return to previous tab";
  const projectName = root === undefined ? all : model.nodes.get(root)?.label || missing;
  const activeNode = path ? model.nodes.get(path) : undefined;
  return <section className="main-tab dispatch-tab" aria-label={name}
    onKeyDown={event => { if (event.key === "Escape" && drawer) { setDrawer(false); event.stopPropagation(); } }}>
    <header>
      <button className="dispatch-drawer" type="button" aria-label={treeTitle} title={treeTitle}
        aria-expanded={drawer} onClick={() => setDrawer(!drawer)}><Icon name="sidebarLeft" /></button>
      <Icon name="chip" /><strong>{name}</strong>
      {stale && <small role="status" className="dispatch-warn">{zh ? "核心更新中，任務為先前快照" : "Core updating · previous task snapshot"}</small>}
      <span>{activeNode ? label(activeNode) : projectName}</span>
      <button type="button" className="dispatch-close" title={back} aria-label={back} onClick={close}><Icon name="xmark" /></button>
    </header>
    <DispatchSummary client={client} bots={view.bots} tasks={scoped} projectName={projectName} scope={scope} stale={stale}
      zh={zh} limit={view.settings?.claudeWorkerLimit} />
    <div className="dispatch-workspace" data-drawer={drawer}>
      {drawer && <button type="button" className="dispatch-scrim" aria-label={zh ? "關閉側欄" : "Close sidebar"} onClick={() => setDrawer(false)} />}
      <nav aria-label={treeTitle} ref={tree} onScroll={event => { memory.treeScroll = event.currentTarget.scrollTop; }}>
        <input className="dispatch-quick" type="search" value={treeSearch} onChange={event => setTreeSearch(event.target.value)}
          aria-label={treeTitle} placeholder={zh ? "快篩任務樹" : "Filter tree"} />
        <button type="button" className="dispatch-all" aria-pressed={!path} onClick={() => select()}>{all} <small>{model.tasks.length}</small></button>
        {model.projects.map(node => node.count > 0 || node.key === root ? renderNode(node, 0, node.key) : null)}
      </nav>
      <section className="dispatch-list">
        <div className="dispatch-filters">
          <label><Icon name="search" /><input type="search" placeholder={search} aria-label={search} value={filter.search ?? ""}
            onChange={event => change({ search: event.target.value })} /></label>
          <select aria-label={status} value={filter.status ?? ""} onChange={event => change({ status: event.target.value })}>
            <option value="">{status}</option>
            {Object.entries(states).map(([key, names]) => <option key={key} value={key}>{names[zh ? 1 : 0]}</option>)}
          </select>
          <select aria-label={engine} value={filter.engine ?? ""} onChange={event => change({ engine: event.target.value })}>
            <option value="">{engine}</option>
            {Object.entries(engineNames).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
            <option value="unknown">{missing}</option>
          </select>
          <small>{rows.length}</small>
        </div>
        <div ref={list} className="dispatch-scroll" onScroll={event => { memory.scroll = event.currentTarget.scrollTop; }}>
          <div className="dispatch-grid dispatch-head">
            {(zh ? ["任務", "負責 Worker", "狀態", "最近進度", "下一步"] : ["Task", "Worker", "State", "Latest", "Next"]).map(text => <span key={text}>{text}</span>)}
          </div>
          {rows.map(task => {
            const { row, owner, fields, key } = task;
            const opened = expanded === key;
            const progress = obstruction(task, zh) || fields.progress || (row.outputTokens != null ? row.outputTokens.toLocaleString() + " tokens" : missing);
            return <Fragment key={key}>
              <button type="button" className="dispatch-grid dispatch-row" aria-expanded={opened}
                onClick={() => setExpanded(opened ? undefined : key)}>
                <span title={task.title}><Icon name="chevronLeft" size={10} /> {task.title}</span>
                <span title={[owner.name, row.title, row.workerEngine && engineNames[row.workerEngine], row.workerModel || missing].filter(Boolean).join(" · ")}>
                  {row.workerEngine && <EngineMark engine={row.workerEngine} size={12} />} {row.title}<small>{owner.name}</small>
                </span>
                <span data-state={stale ? "snapshot" : task.status}>{stale && (zh ? "上次：" : "Last: ")}{states[task.status][zh ? 1 : 0]}<small>{clock(row.endedAt ?? row.startedAt)}</small></span>
                <span data-label={zh ? "最近進度" : "Latest"} title={progress}>{progress}</span>
                <span data-label={zh ? "下一步" : "Next"} title={fields.next}>{fields.next || missing}</span>
              </button>
              {opened && <Detail task={task} client={client} zh={zh} />}
            </Fragment>;
          })}
          {!rows.length && <p role="status">{!view.ready ? (zh ? "正在讀取…" : "Loading…")
            : !scoped.length ? (zh ? "尚無任務回報" : "No tasks reported") : (zh ? "沒有符合條件的任務" : "No matching tasks")}</p>}
        </div>
      </section>
    </div>
    <Queue tasks={scoped} scope={scope} view={view} zh={zh} />
  </section>;
}
