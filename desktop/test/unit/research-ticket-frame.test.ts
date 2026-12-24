// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import type { Answer, Ask, Question, Section, Submission, Ticket } from "../../plugin-sdk/tickets/store";
import type { State } from "../../plugin-sdk/tickets/model";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { chromeIconPaths } from "../../src/contract/chrome-icon-paths";
import { engineIcon } from "../../plugin-sdk/icons";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { declarations, parseCssRules } from "../helpers/css-rules";
import { createHash } from "node:crypto";
import { CSP, FIT_SCRIPT, FIT_SCRIPT_HASH, REPORT_MAX_HEIGHT, REPORT_SANDBOX, type ReportMarks, reportDocument, reportFrame, watchReport } from "../../builtin-plugins/botling.tickets/src/report-frame";
import { citeState, reportMarks, sectionTitles } from "../../builtin-plugins/botling.tickets/src/qa";
import { LABEL_CHARS, LIVE_LINES, ago, drawProgress, left, patchLive, progressOf, shortNote, span } from "../../builtin-plugins/botling.tickets/src/progress";
import { desktop } from "../helpers";
import { EXAMPLE_REPORT, helpFor } from "../../builtin-plugins/botling.tickets/src/args";
import { CARD_LINES, CARD_THEME_VARS } from "../../builtin-plugins/botling.tickets/src/live-card";
import { CARD_COUNT_LIMIT } from "../../plugin-sdk/tickets/report-md";
import { LIVE_TAIL_BYTES, type LiveReading } from "../../plugin-sdk/live-source";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

it("renders offline charts in a scriptless sandbox and strips active or external content", () => {
  const input = `<title>Report</title><style>h1{color:teal}</style>
    <script>window.parent.postMessage("leak","*")</script><base href="https://example.invalid/">
    <meta http-equiv="refresh" content="0; https://example.invalid/">
    <link rel="stylesheet" href="https://example.invalid/style.css"><h1 onclick="run()">Question</h1>
    <svg id="plot"><path d="M0 0L5 5"/></svg><img src="data:image/png;base64,AA==" srcset="https://example.invalid/i">
    <a id="outside" href="https://example.invalid/" target="_top">Outside</a>
    <a id="local" href="#plot">Chart</a><iframe src="https://example.invalid/"></iframe>`;
  const frame = reportFrame(input);
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.srcdoc).toBe(reportDocument(input));
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")?.split("; ");
  expect(csp).toEqual(expect.arrayContaining(["default-src 'none'", "frame-src 'none'", "form-action 'none'", "img-src data:"]));
  // The report's own script is gone; the one left is the frame's measurer.
  expect([...doc.querySelectorAll("script")].map(script => script.textContent)).toEqual([FIT_SCRIPT]);
  expect(frame.srcdoc).not.toContain("leak");
  expect(doc.querySelector("base, link, iframe, [onclick], [srcset], [target]")).toBeNull();
  expect(doc.querySelector('[http-equiv="refresh"], #outside[href]')).toBeNull();
  expect(doc.querySelector("#local")?.getAttribute("href")).toBe("#plot");
  expect(doc.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
  expect(doc.querySelector("#plot path")?.getAttribute("d")).toBe("M0 0L5 5");
});

it("keeps the report mounted through progress and topic edits and draws the app icons", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const bundle = join(desktop, "out", "builtin-plugins", "botling.tickets", "dist", "web.js");
  const { activate } = await import(/* @vite-ignore */ bundle);
  const root = document.createElement("div");
  document.body.append(root);
  let rows = [row("T-01", {
    text: "Question", topic: "待歸類", updatedAt: "2026-12-12T06:32:00Z", assigned: { worker: "Worker", taskId: "w-5" },
    reportPath: ".bot/tickets/T-01/report.html",
  })];
  let capacity = { limit: 4, running: 4, queuedTaskIds: ["w-5"] };
  let html = "<h1>First report</h1>";
  const host = vi.fn(async (method: string, params: { topic?: string }) => {
    if (method === "workerCapacity") return capacity;
    if (method === "report") return html;
    if (method === "setTopic") {
      rows = [{ ...rows[0]!, topic: params.topic! }];
      return rows[0];
    }
    return rows;
  });
  let dispose = () => {};
  activate({
    context: { botId: "project" }, host: { call: host },
    panels: { register: (_id: string, mount: (root: HTMLElement) => () => void) => { dispose = mount(root); } },
  });
  const button = (label: string) => root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector(".ask .abtn path")?.getAttribute("d")).toBe(chromeIconPaths.arrowUp);
    expect(root.querySelector(".worker-capacity")?.textContent).toBe("4/41");
    expect([...root.querySelectorAll(".worker-capacity path")].map(path => path.getAttribute("d")))
      .toEqual([chromeIconPaths.workers, chromeIconPaths.queue]);
    expect(root.querySelector(".worker-capacity")?.getAttribute("aria-label")).toBe("Worker 執行中 4，上限 4，排隊中 1");
    expect(root.querySelector(".ticket-row")?.textContent).toContain("排隊中");
    root.querySelector<HTMLButtonElement>(".ticket-row")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector(".statepick .state")?.textContent).toContain("排隊中");
    const frame = root.querySelector("iframe")!;
    expect(frame.srcdoc).toContain("First report");
    const removed: Node[] = [];
    const watch = new MutationObserver(records => { for (const record of records) removed.push(...record.removedNodes); });
    watch.observe(root, { childList: true, subtree: true });
    try {
      capacity = { ...capacity, queuedTaskIds: [] };
      rows = [{ ...rows[0]!, steps: [{ step: "1/3", note: "Worker progress", at: "2026-12-12T06:33:00Z" }] }];
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.textContent).toContain("Worker progress");
      expect(root.querySelector(".worker-capacity")?.textContent).toBe("4/40");
      expect(root.querySelector(".statepick .state")?.textContent).not.toContain("排隊中");
      expect(root.querySelector("iframe")).toBe(frame);
      expect(removed.some(node => node === frame || node.contains(frame))).toBe(false);

      expect(root.querySelector(".pg-kv .c-step")?.textContent).toContain("1/3");
      expect(root.querySelector(".pg-line .worker")?.textContent).toBe("Worker");
      expect(root.querySelector(".note-by time")?.getAttribute("datetime")).toBe(rows[0].updatedAt);
      // A running question's progress is open: its steps, and the worker with its task id on hover.
      expect(root.querySelector(".pg-line .worker")?.getAttribute("title")).toContain("w-5");
      // The step written since the last draw pulses the dot once.
      expect(root.querySelector(".pg-dot.pulse")).not.toBeNull();
      rows = [{ ...rows[0]!, steps: [...rows[0]!.steps, { step: "3/3", note: "Final comparison", at: "2026-12-12T06:34:00Z" }] }];
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.querySelector(".pg-steps")?.textContent).toContain("Final comparison");
      expect(root.querySelector(".pg-dot.pulse")).not.toBeNull();
      button("展開閱讀報告").click();
      expect(root.querySelector("nav")?.hidden).toBe(true);
      expect(root.querySelector<HTMLElement>("#composer-slot")?.hidden).toBe(true);
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
      button("回到工單").click();
      expect(root.querySelector("nav")?.hidden).toBe(false);
      // The header's title button (df2c86b7e) shows the question's words ("Question") until the ticket has a title.
      expect(root.querySelector(".meta")?.textContent).toBe("T-01Question");
      expect(root.querySelector(".meta .title-edit")?.textContent).toBe("Question");
      expect(root.querySelector(".meta .topic path")?.getAttribute("d")).toBe(chromeIconPaths.pencil);
      // Type and topic are in ⋯.
      button("類型、主題與合併").click();
      expect(root.querySelector("#pop")?.textContent).toContain("類型 · 不懂的問題");
      const input = root.querySelector<HTMLInputElement>('[aria-label="工單主題"]')!;
      input.value = "資料";
      capacity = { ...capacity, running: 3 };
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.querySelector('[aria-label="工單主題"]')).toBe(input);
      button("儲存主題").click();
      button("儲存主題").click();
      await vi.advanceTimersByTimeAsync(0);
      expect(host.mock.calls.filter(([method]) => method === "setTopic")).toHaveLength(1);
      expect(host).toHaveBeenCalledWith("setTopic", { botId: "project", id: "T-01", topic: "資料" });
      expect(rows[0]!.topic).toBe("資料");
      expect(root.querySelector("iframe")).toBe(frame);
      expect(removed.some(node => node === frame || node.contains(frame))).toBe(false);

      fromFrame(frame, { type: "botling.report-height", height: 1800 });
      expect(frame.style.height).toBe("1800px");
      html = "<h1>Updated report</h1>";
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.querySelector("iframe")).not.toBe(frame);
      expect(root.querySelector("iframe")?.srcdoc).toContain("Updated report");
      // The new frame starts as tall as the old one, so the page keeps the reader's place until it is measured.
      expect(root.querySelector("iframe")?.style.height).toBe("1800px");
    } finally { watch.disconnect(); }
  } finally { dispose(); }
});

it("teaches one report format (report.md with cards) and leaves each tool's details to its --help", () => {
  const folder = join(desktop, "builtin-plugins", "botling.tickets", "skills", "research-tickets");
  expect(readdirSync(folder).sort()).toEqual(["SKILL.md", "example"]);
  // The example report the guide and report --help point to: its cards are the ones it places, drawn without scripts.
  const example = join(folder, "example");
  expect(EXAMPLE_REPORT).toBe(example);
  const placed = [...readFileSync(join(example, "report.md"), "utf8").matchAll(/^<render file="cards\/([\w-]+\.html)"\/>$/gm)].map(match => match[1]);
  expect(placed.length).toBeGreaterThan(0);
  expect(readdirSync(join(example, "cards")).sort()).toEqual([...placed].sort());
  for (const name of placed) expect(readFileSync(join(example, "cards", name!), "utf8")).not.toMatch(/<script|https?:/i);
  const skill = readFileSync(join(folder, "SKILL.md"), "utf8");
  // What each tool is for, and where its details are.
  for (const text of ["report.md", '<render file="cards/NAME.html"/>', "{#s1}", "--watch", "--card", "--preview", "step --help", "report --help"]) {
    expect(skill).toContain(text);
  }
  // The older one-page format is still read but no longer taught, and no writing rules (length, tone, order).
  expect(skill).not.toMatch(/report\.html|no `<script>`|Design it freely|answer first|concise|onData|128 KiB/);
  expect(skill).not.toMatch(/template|botling\.report|build-report|caption/i);
  // The details sit in the CLI's help, written from the limits the code holds.
  expect(helpFor("step")).toContain("botling.onData(fn)");
  expect(helpFor("step")).toContain(`last ${CARD_LINES} lines`);
  expect(helpFor("step")).toContain(`${LIVE_TAIL_BYTES / 1024} KB`);
  for (const name of CARD_THEME_VARS) expect(helpFor("step")).toContain(name);
  expect(helpFor("report")).toContain('<render file="cards/NAME.html"/>');
  expect(helpFor("report")).toContain(`${CARD_COUNT_LIMIT} cards`);
  expect(helpFor("report")).toMatch(/--preview draws the saved report\.md[\s\S]*728 px wide/);
  expect(helpFor("report")).not.toMatch(/360/);
  expect(helpFor("report")).toContain(`${EXAMPLE_REPORT}/report.md`);
  expect(skill).toContain("`example/report.md` beside this guide");
  for (const name of ["--fg", "--c1", "--grid"]) expect(helpFor("report")).toContain(name);
  expect(helpFor()).toContain("step --help");
  expect(helpFor("list")).toBe(helpFor());
});

const AT = "2026-12-12T00:03:00Z";
const answer = (text: string | null = "已答", cites: Answer["cites"] = []): Answer => ({ text, at: AT, cites });
const question = (values: Partial<Question> = {}): Question => ({
  requestId: crypto.randomUUID(), text: "那現在 μ 的估計還差哪裡了", at: AT, delivery: "sent", answer: null, ...values,
});
/** A report section as `report` recorded it: its revisions, each with the question it was made for. */
const section = (id: string, title: string, log: [number, number | null][]): Section => ({
  id, title, hash: "0123456789abcdef", rev: log.at(-1)![0], log: log.map(([rev, q]) => ({ rev, q })),
});

/** A ticket as the host lists it. The state is never stored: `state` sets up what it is derived from (model.ts). */
function row(id: string, values: Partial<Ticket> & { state?: State } = {}): Ticket {
  const { state = "規劃中", ...rest } = values;
  const derived: Partial<Ticket> = state === "待審視" ? { answer: answer() }
    : state === "已解" ? { answer: answer(), solvedAt: AT }
    : state === "執行中" ? { steps: [{ step: "1/2", note: "研究中", at: AT, q: 1 }] } : {};
  return {
    id, requestId: crypto.randomUUID(), text: "Question " + id, topic: "constructor", type: "不懂的問題",
    assigned: null, delivery: "sent", steps: [], reportPath: null, judgement: false, parentId: null, origin: null,
    answer: null, questions: [], sections: [], solvedAt: null,
    createdAt: "2026-12-12T00:01:00Z", updatedAt: "2026-12-12T00:02:00Z", ...derived, ...rest,
  };
}

type Params = { id?: string; submission?: Submission; question?: Ask; requestId?: string };

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };

/** The values one storage key was given, in order (the fold and the last place share the plugin's storage). */
const sets = (set: { mock: { calls: unknown[][] } }, key: string) => set.mock.calls.filter(([name]) => name === key).map(([, value]) => value);

async function mountPanel(rows: Ticket[], respond: (method: string, params: Params) => unknown = () => null, storage?: Storage, botId = "project", now?: string, extra: object = {}) {
  vi.useFakeTimers(now === undefined ? undefined : { now: new Date(now) });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const bundle = join(desktop, "out", "builtin-plugins", "botling.tickets", "dist", "web.js");
  const { activate } = await import(/* @vite-ignore */ bundle);
  const root = document.createElement("div");
  document.body.append(root);
  const call = vi.fn(async (method: string, params: Params) => respond(method, params) ?? (method === "list" ? [...rows] : null));
  let dispose = () => {};
  activate({
    context: { botId }, host: { call }, ...(storage ? { storage } : {}), ...extra,
    panels: { register: (_id: string, mount: (root: HTMLElement) => () => void) => { dispose = mount(root); } },
  });
  await vi.advanceTimersByTimeAsync(0);
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const click = (label: string) => find('button[aria-label="' + label + '"]').click();
  const item = (text: string, selector = "#pop button") =>
    [...root.querySelectorAll<HTMLButtonElement>(selector)].find(node => node.textContent?.includes(text))!.click();
  const input = root.querySelector("textarea")!;
  const type = (text: string) => { input.value = text; input.dispatchEvent(new Event("input")); };
  const enter = (options: KeyboardEventInit = {}) => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true, ...options }));
  return { root, call, find, click, item, input, type, enter, dispose };
}

it("moves through its menus by keyboard like the app's menus and gives focus back to their button", async () => {
  const rows = [row("T-01"), row("T-02", { topic: "beta" }), row("T-03", { topic: "gamma" })];
  const { root, find, dispose } = await mountPanel(rows);
  const key = (name: string, init: KeyboardEventInit = {}) =>
    (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }));
  const focused = () => document.activeElement as HTMLElement;
  const pop = () => find("#pop");
  const anchor = (label: string) => find('button[aria-label="' + label + '"]');
  try {
    // ArrowDown on a closed menu's button opens it on the checked choice; one item is in the tab order.
    const filter = anchor("依主題篩選");
    expect(filter.getAttribute("aria-haspopup")).toBe("menu");
    expect(filter.getAttribute("aria-expanded")).toBe("false");
    filter.focus();
    key("ArrowDown");
    expect(pop().hidden).toBe(false);
    expect(pop().getAttribute("role")).toBe("menu");
    expect(anchor("依主題篩選").getAttribute("aria-expanded")).toBe("true");
    const items = () => [...pop().querySelectorAll<HTMLButtonElement>("button")];
    expect(items().map(node => [node.getAttribute("role"), node.getAttribute("aria-checked")])).toEqual([
      ["menuitemradio", "true"], ["menuitemradio", "false"], ["menuitemradio", "false"], ["menuitemradio", "false"]]);
    expect(items().every(node => !node.hasAttribute("aria-pressed"))).toBe(true);
    expect(pop().querySelector(".hr")!.getAttribute("role")).toBe("separator");
    expect(focused().textContent).toContain("全部主題");
    // Arrows wrap; Home / End; the focused item is the only one with tabindex 0.
    key("ArrowUp");
    expect(focused().textContent).toContain("gamma");
    key("ArrowDown");
    expect(focused().textContent).toContain("全部主題");
    key("End");
    expect(focused().textContent).toContain("gamma");
    key("Home");
    key("ArrowDown");
    expect(focused().textContent).toContain("constructor");
    key("ArrowDown");
    expect(focused().textContent).toContain("beta");
    expect(items().map(node => node.tabIndex)).toEqual([-1, -1, 0, -1]);
    // Type-ahead finds the next item starting with the letter.
    key("g");
    expect(focused().textContent).toContain("gamma");
    key("ArrowUp");
    // A poll redraws the menu: the keyboard stays on the same item.
    await vi.advanceTimersByTimeAsync(2500);
    expect(focused().textContent).toContain("beta");
    expect(focused().closest("#pop")).not.toBeNull();
    // Escape closes it and returns to its button.
    key("Escape");
    expect(pop().hidden).toBe(true);
    expect(focused()).toBe(anchor("依主題篩選"));
    expect(focused().getAttribute("aria-expanded")).toBe("false");
    // ArrowUp opens on the last item; Enter chooses it once, and focus goes back to the redrawn button.
    key("ArrowUp");
    expect(focused().textContent).toContain("gamma");
    key("Enter");
    await vi.advanceTimersByTimeAsync(0);
    expect(pop().hidden).toBe(true);
    expect(find(".list").textContent).not.toContain("T-01");
    expect(find(".list").textContent).toContain("T-03");
    expect(focused().getAttribute("data-menu")).toBe("filter");
    // Tab leaves a menu from its button (the browser then moves on from there).
    focused().click();
    expect(pop().hidden).toBe(false);
    expect(focused().textContent).toContain("gamma");
    key("Tab");
    expect(pop().hidden).toBe(true);
    expect(focused().getAttribute("data-menu")).toBe("filter");
    // The topic editor is a dialog: its box first, arrows reach the topics, Tab cycles inside it.
    anchor("類型、主題與合併").click();
    expect(pop().getAttribute("role")).toBe("dialog");
    expect(anchor("類型、主題與合併").getAttribute("aria-haspopup")).toBe("dialog");
    expect(focused().getAttribute("aria-label")).toBe("工單主題");
    key("Home");
    expect(focused().getAttribute("aria-label")).toBe("工單主題");
    key("ArrowDown");
    expect(focused().getAttribute("aria-label")).toBe("儲存主題");
    key("Tab", { shiftKey: true });
    key("Tab", { shiftKey: true });
    expect(focused().closest("#pop")).not.toBeNull();
    // The last stop is the merge list, after the topics.
    expect(focused().textContent).toContain("併進來");
    key("Escape");
    expect(pop().hidden).toBe(true);
    expect(focused().getAttribute("data-menu")).toBe("edit");
    expect(root.querySelectorAll('#pop [role="menuitem"]')).toHaveLength(0);
  } finally { dispose(); }
});

it("remembers the folded question tree in the frame's shell storage across tickets, remounts and an early click", async () => {
  const kept = new Map<string, unknown>();
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const rows = [row("T-01", { parentId: null }), row("T-02", { parentId: "T-01" })];
  const first = await mountPanel(rows, undefined, storage);
  try {
    expect(first.find("nav").hidden).toBe(false);
    first.click("收合工單列表");
    await vi.advanceTimersByTimeAsync(0);
    expect(first.find("nav").hidden).toBe(true);
    expect(sets(storage.set, "railCollapsed")).toEqual([true]);
    first.find(".subq").click();
    await vi.advanceTimersByTimeAsync(2500);
    expect(first.find(".meta .id").textContent).toBe("T-02");
    expect(first.find("nav").hidden).toBe(true);
  } finally { first.dispose(); }
  document.body.replaceChildren();

  // A new mount (another tab or chat, an app restart: the shell storage is on disk) reads the fold back.
  const second = await mountPanel(rows, undefined, storage);
  try {
    expect(storage.get).toHaveBeenCalledWith("railCollapsed");
    expect(second.find("nav").hidden).toBe(true);
    second.click("展開工單列表");
    await vi.advanceTimersByTimeAsync(0);
    expect(second.find("nav").hidden).toBe(false);
    expect(sets(storage.set, "railCollapsed")).toEqual([true, false]);
  } finally { second.dispose(); }
  document.body.replaceChildren();

  // A click made before the storage answers wins over the stored value; a storage that fails leaves the tree open.
  kept.set("railCollapsed", true);
  let answer = (_value: unknown) => {};
  const slow = { get: vi.fn((key: string) => key === "railCollapsed" ? new Promise<unknown>(resolve => { answer = resolve; }) : Promise.resolve()),
    set: vi.fn(async (_key: string, _value: unknown) => {}) };
  const third = await mountPanel(rows, undefined, slow);
  try {
    await vi.advanceTimersByTimeAsync(100);
    third.click("收合工單列表");
    third.click("展開工單列表");
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(third.find("nav").hidden).toBe(false);
    expect(sets(slow.set, "railCollapsed")).toEqual([true, false]);
  } finally { third.dispose(); }
  document.body.replaceChildren();
  const broken = { get: vi.fn(async () => { throw new Error("storage unavailable"); }), set: vi.fn(async () => { throw new Error("full"); }) };
  const fourth = await mountPanel(rows, undefined, broken);
  try {
    expect(fourth.find("nav").hidden).toBe(false);
    fourth.click("收合工單列表");
    await vi.advanceTimersByTimeAsync(0);
    expect(fourth.find("nav").hidden).toBe(true);
  } finally { fourth.dispose(); }
});

it("waits briefly for the stored fold before the first draw and still folds on a late answer", async () => {
  const rows = [row("T-01"), row("T-02")];
  const slowStorage = () => {
    let answer = (_value: unknown) => {};
    return { answer: (value: unknown) => answer(value), set: vi.fn(async (_key: string, _value: unknown) => {}),
      get: vi.fn((key: string) => key === "railCollapsed" ? new Promise<unknown>(resolve => { answer = resolve; }) : Promise.resolve()) };
  };
  // The list arrives first: the tree is not painted open while the storage has not answered yet.
  const early = slowStorage();
  const first = await mountPanel(rows, undefined, early);
  try {
    expect(first.root.textContent).toContain("正在載入研究工單");
    expect(first.find("nav").hidden).toBe(true);
    early.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.root.textContent).not.toContain("正在載入研究工單");
    expect(first.find(".meta .id").textContent).toBe("T-01");
    expect(first.find("nav").hidden).toBe(true);
  } finally { first.dispose(); }
  document.body.replaceChildren();

  // After the wait the list is drawn open; an answer that comes later, with no click in between, still folds it.
  const late = slowStorage();
  const second = await mountPanel(rows, undefined, late);
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(second.find("nav").hidden).toBe(false);
    late.answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.find("nav").hidden).toBe(true);
    expect(sets(late.set, "railCollapsed")).toEqual([]);
  } finally { second.dispose(); }
});

it("keeps the folded tree when the view is switched in a narrow window and the window is widened again", async () => {
  const kept = new Map<string, unknown>();
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const { find, click, item, dispose } = await mountPanel([row("T-01"), row("T-02")], undefined, storage);
  const resize = async (width: number) => {
    vi.stubGlobal("innerWidth", width);
    window.dispatchEvent(new Event("resize"));
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    click("收合工單列表");
    await vi.advanceTimersByTimeAsync(0);
    expect(find("nav").hidden).toBe(true);
    await resize(390);
    click("返回工單列表");
    expect(find("nav").hidden).toBe(false);
    click("切換檢視 · 依狀態");
    item("未解聚焦");
    click("切換檢視 · 未解聚焦");
    item("依狀態");
    await vi.advanceTimersByTimeAsync(0);
    expect(find("nav").hidden).toBe(false);
    await resize(1200);
    expect(find("nav").hidden).toBe(true);
    expect(sets(storage.set, "railCollapsed")).toEqual([true]);
    expect(kept.get("railCollapsed")).toBe(true);
  } finally { dispose(); }
});

type Panel = Awaited<ReturnType<typeof mountPanel>>;
const scrollTo = (node: HTMLElement, top: number) => { node.scrollTop = top; node.dispatchEvent(new Event("scroll")); };

/** A box for `getBoundingClientRect`. */
const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 800, width: 800, height, x: 0, y: top, toJSON() {} }) as DOMRect;

/** A message from a report frame's own window (an opaque origin says "null"), as the panel's window gets it. */
function fromFrame(frame: HTMLIFrameElement, data: unknown, origin = "null", source: Window | null = frame.contentWindow) {
  window.dispatchEvent(new MessageEvent("message", { data, origin, source }));
}

/**
 * Runs the report frame's measurer (`FIT_SCRIPT`) on `doc`, as the frame would, with the frame's own names given in:
 * returns what it posts to the panel, its message and load handlers, and its ResizeObserver callbacks.
 */
function runMeasurer(doc: Document, scrollY = 0) {
  const posts: unknown[] = [], handlers = new Map<string, (event: unknown) => void>(), observed: Element[] = [];
  let resized: (() => void) | undefined;
  const parent = { postMessage: (message: unknown, target: string) => { expect(target).toBe("*"); posts.push(message); } };
  class Observer { constructor(run: () => void) { resized = run; } observe(target: Element) { observed.push(target); } }
  new Function("document", "parent", "addEventListener", "ResizeObserver", "scrollY", FIT_SCRIPT)(
    doc, parent, (type: string, handler: (event: unknown) => void) => handlers.set(type, handler), Observer, scrollY);
  return { posts, parent, observed, resize: () => resized!(), on: (type: string, event: unknown = {}) => handlers.get(type)!(event) };
}

/** A page whose scroll offset stops at its end: 200px past the view, plus the report frame's height once it has one. */
function clampedScroll() {
  const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  const offsets = new WeakMap<Element, number>();
  const end = (node: Element) => 200 + (parseInt(node.querySelector<HTMLElement>(".frame iframe")?.style.height ?? "") || 0);
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) { return offsets.get(this) ?? 0; },
    set(this: Element, top: number) { offsets.set(this, Math.max(0, Math.min(top, this.id === "messages" ? end(this) : top))); },
  });
  return () => Object.defineProperty(Element.prototype, "scrollTop", native);
}

/** Chromium's scrolling: an element inside `[hidden]` (display:none) has no scroll offset and drops one written to it. */
function chromiumScroll() {
  const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  const offsets = new WeakMap<Element, number>();
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) { return this.closest("[hidden]") ? 0 : offsets.get(this) ?? 0; },
    set(this: Element, top: number) { if (!this.closest("[hidden]")) offsets.set(this, top); },
  });
  return () => Object.defineProperty(Element.prototype, "scrollTop", native);
}

it("brings back the last ticket, its reading mode and scroll per project, and falls back when it is gone", async () => {
  const kept = new Map<string, unknown>();
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const rows = [row("T-01"), row("T-02", { state: "已解", reportPath: ".bot/tickets/T-02/report.html" }), row("T-03")];
  const report = (method: string) => method === "report" ? "<h1>Report</h1>" : null;
  const first = await mountPanel(rows, report, storage);
  try {
    expect(first.find(".meta .id").textContent).toBe("T-01");
    first.item("T-02", ".ticket-row");
    await vi.advanceTimersByTimeAsync(0);
    first.click("展開閱讀報告");
    await vi.advanceTimersByTimeAsync(0);
    // Scrolling writes once it settles, not on every scroll event.
    const before = sets(storage.set, "lastTicket:project").length;
    for (const top of [40, 80, 120]) scrollTo(first.find("#messages"), top);
    await vi.advanceTimersByTimeAsync(300);
    expect(sets(storage.set, "lastTicket:project").slice(before)).toEqual([{ id: "T-02", focus: false, reading: true, top: 120, quote: 0 }]);
  } finally { first.dispose(); }
  document.body.replaceChildren();

  // Another tab, chat or an app restart: the same project opens on that ticket, in reading mode, at that scroll.
  const restoreScrolling = chromiumScroll();
  const second = await mountPanel(rows, report, storage);
  try {
    expect(storage.get).toHaveBeenCalledWith("lastTicket:project");
    expect(second.find(".meta .id").textContent).toBe("T-02");
    expect(second.find("nav").hidden).toBe(true);
    expect(second.root.querySelector('[aria-label="回到工單"]')).not.toBeNull();
    expect(second.root.querySelector("iframe")?.srcdoc).toContain("Report");
    expect(second.find("#messages").scrollTop).toBe(120);
    // The questions are hidden while reading and come back when reading mode ends.
    expect(second.find(".qa").hidden).toBe(true);
    second.click("回到工單");
    expect(second.find(".list").textContent).toContain("T-02");
    expect(second.find(".qa").hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(storage.set).toHaveBeenLastCalledWith("lastTicket:project", { id: "T-02", focus: false, reading: false, top: 120, quote: 0 });
  } finally { second.dispose(); restoreScrolling(); }
  document.body.replaceChildren();

  // Each project keeps its own place.
  const other = await mountPanel(rows, report, storage, "other");
  try {
    expect(storage.get).toHaveBeenCalledWith("lastTicket:other");
    expect(other.find(".meta .id").textContent).toBe("T-01");
    expect(other.find("#messages").scrollTop).toBe(0);
  } finally { other.dispose(); }
  document.body.replaceChildren();

  // A ticket that no longer exists, or a value that is not a place, opens today's default without an error.
  for (const stale of [{ id: "T-09", focus: false, reading: true, top: 50, quote: 0 }, { id: "constructor" }, "__proto__", [1], null]) {
    kept.set("lastTicket:project", stale);
    const gone = await mountPanel(rows, report, storage);
    try {
      expect(gone.find(".meta .id").textContent).toBe("T-01");
      expect(gone.find("nav").hidden).toBe(false);
      expect(gone.find("#notice").textContent).toBe("");
    } finally { gone.dispose(); }
    document.body.replaceChildren();
  }
});

it("brings back the board or the narrow list when no ticket was open", async () => {
  const kept = new Map<string, unknown>();
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const rows = [row("T-01"), row("T-02")];
  const first = await mountPanel(rows, undefined, storage);
  try {
    first.click("切換檢視 · 依狀態");
    first.item("未解聚焦");
    await vi.advanceTimersByTimeAsync(300);
    expect(kept.get("lastTicket:project")).toEqual({ id: null, focus: true, reading: false, top: 0, quote: 0 });
  } finally { first.dispose(); }
  document.body.replaceChildren();
  const board = await mountPanel(rows, undefined, storage);
  try {
    expect(board.find(".lanes").hidden).toBe(false);
    expect(board.root.querySelector(".meta")).toBeNull();
  } finally { board.dispose(); }
  document.body.replaceChildren();

  // Narrow: the list was last, so a new mount shows the list; a ticket that was open comes back instead of the list.
  kept.set("lastTicket:project", { id: null, focus: false, reading: false, top: 0, quote: 0 });
  vi.stubGlobal("innerWidth", 390);
  const narrow = await mountPanel(rows, undefined, storage);
  try {
    expect(narrow.find("main").hidden).toBe(true);
    expect(narrow.find("nav").hidden).toBe(false);
  } finally { narrow.dispose(); }
  document.body.replaceChildren();
  kept.set("lastTicket:project", { id: "T-02", focus: false, reading: false, top: 0, quote: 0 });
  const opened = await mountPanel(rows, undefined, storage);
  try {
    expect(opened.find("main").hidden).toBe(false);
    expect(opened.find(".meta .id").textContent).toBe("T-02");
    opened.click("返回工單列表");
    expect(opened.find("main").hidden).toBe(true);
  } finally { opened.dispose(); }
});

it("does not overwrite the stored place before it is read, follows a late answer, and lets an early pick win", async () => {
  const rows = [row("T-01"), row("T-02"), row("T-03")];
  const slowStorage = () => {
    let answer = (_value: unknown) => {};
    return { answer: (value: unknown) => answer(value), set: vi.fn(async (_key: string, _value: unknown) => {}),
      get: vi.fn((key: string) => key === "lastTicket:project" ? new Promise<unknown>(resolve => { answer = resolve; }) : Promise.resolve()) };
  };
  const place = { id: "T-02", focus: false, reading: false, top: 0, quote: 0 };
  const late = slowStorage();
  const first = await mountPanel(rows, undefined, late);
  try {
    await vi.advanceTimersByTimeAsync(400);
    expect(first.find(".meta .id").textContent).toBe("T-01");
    expect(sets(late.set, "lastTicket:project")).toEqual([]);
    late.answer(place);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.find(".meta .id").textContent).toBe("T-02");
  } finally { first.dispose(); }
  document.body.replaceChildren();

  const early = slowStorage();
  const second = await mountPanel(rows, undefined, early);
  try {
    await vi.advanceTimersByTimeAsync(100);
    second.item("T-03", ".ticket-row");
    early.answer(place);
    await vi.advanceTimersByTimeAsync(300);
    expect(second.find(".meta .id").textContent).toBe("T-03");
    expect(sets(early.set, "lastTicket:project")).toEqual([{ ...place, id: "T-03" }]);
  } finally { second.dispose(); }
  document.body.replaceChildren();

  // Anything else the user does on the default ticket before a late answer wins too: a draft, a press, a key, a wheel.
  const press = (panel: Panel, label: string) => {
    panel.find('button[aria-label="' + label + '"]').dispatchEvent(new Event("pointerdown", { bubbles: true }));
    panel.click(label);
  };
  const acts: [string, (panel: Panel) => void][] = [
    ["draft", panel => panel.type("draft")],
    ["fold", panel => press(panel, "收合工單列表")],
    ["key", panel => panel.input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }))],
    ["wheel", panel => panel.find("#messages").dispatchEvent(new Event("wheel"))],
  ];
  for (const [name, act] of acts) {
    const slow = slowStorage();
    const panel = await mountPanel(rows, undefined, slow);
    try {
      await vi.advanceTimersByTimeAsync(400);
      act(panel);
      slow.answer(place);
      await vi.advanceTimersByTimeAsync(0);
      expect(panel.find(".meta .id").textContent, name).toBe("T-01");
      if (name === "draft") expect(panel.input.value).toBe("draft");
      if (name === "fold") expect(panel.find("nav").hidden).toBe(true);
      expect(sets(slow.set, "lastTicket:project"), name).toEqual([{ ...place, id: "T-01" }]);
    } finally { panel.dispose(); }
    document.body.replaceChildren();
  }
});

it("writes the ticket and reading mode at once and a waiting scroll when the page is hidden, without the panel's dispose", async () => {
  const kept = new Map<string, unknown>();
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const rows = [row("T-01"), row("T-02", { reportPath: ".bot/tickets/T-02/report.html" })];
  const report = (method: string) => method === "report" ? "<h1>Report</h1>" : null;
  const first = await mountPanel(rows, report, storage);
  // Switching to the chat removes the frame and its dispose never runs: nothing may wait for it.
  let second: Panel | undefined;
  try {
    first.item("T-02", ".ticket-row");
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("lastTicket:project")).toEqual({ id: "T-02", focus: false, reading: false, top: 0, quote: 0 });
    first.click("展開閱讀報告");
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("lastTicket:project")).toEqual({ id: "T-02", focus: false, reading: true, top: 0, quote: 0 });
    scrollTo(first.find("#messages"), 70);
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("lastTicket:project")).toMatchObject({ top: 0 });
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("lastTicket:project")).toEqual({ id: "T-02", focus: false, reading: true, top: 70, quote: 0 });
    document.body.replaceChildren();
    second = await mountPanel(rows, report, storage);
    expect(second.find(".meta .id").textContent).toBe("T-02");
    expect(second.root.querySelector('[aria-label="回到工單"]')).not.toBeNull();
    expect(second.find("#messages").scrollTop).toBe(70);
  } finally { first.dispose(); second?.dispose(); }
});

it("shows even exact engine names as worker text when assignments lack an engine field", async () => {
  const names = ["Claude", "Codex", "agy", "Antigravity"];
  const rows = names.map((worker, i) => row("T-0" + (i + 1), { assigned: { worker, taskId: "job-" + i } }));
  const { root, find, item, dispose } = await mountPanel(rows);
  try {
    for (const ticket of rows) {
      item(ticket.id, ".ticket-row");
      expect(root.querySelector(".pg-line .engine-mark")).toBeNull();
      expect(find(".pg-line .worker").textContent).toBe(ticket.assigned?.worker);
    }
  } finally { dispose(); }
});

it("styles SDK engine marks with distinct Chat colours in the shipped panel stylesheet", async () => {
  const { root, dispose } = await mountPanel([]);
  try {
    const rules = parseCssRules(root.querySelector("style")!.textContent!);
    const tokens = declarations(rules, ":root");
    const chat = parseCssRules(readChatCss());
    for (const engine of ["claude", "codex", "agy"] as const) {
      const selector = ".engine-mark[data-engine=" + engine + "]";
      expect(engineIcon(engine).matches(selector)).toBe(true);
      const token = "--" + engine;
      const color = declarations(rules, selector).get("color");
      expect(color).toBe("var(" + token + ")");
      expect(color).toBe(declarations(chat, ".engine-icon." + engine).get("color"));
      expect(tokens.get(token)).toBeTruthy();
    }
  } finally { dispose(); }
});

it("waits for a successful list before showing first use and recovers from the initial read failure", async () => {
  let fail = () => {};
  const pending = new Promise<Ticket[]>((_, reject) => { fail = () => reject(new Error("工單清單暫時無法讀取")); });
  const list = vi.fn().mockReturnValueOnce(pending).mockReturnValue([]);
  const { root, find, dispose } = await mountPanel([], method => method === "list" ? list() : null);
  try {
    expect(find(".empty [role=status]").textContent).toContain("正在載入研究工單");
    expect(root.textContent).not.toContain("還沒有研究工單");
    fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(find(".empty [role=alert]").textContent).toContain("工單清單暫時無法讀取");
    expect(root.textContent).not.toContain("還沒有研究工單");
    await vi.advanceTimersByTimeAsync(2500);
    expect(list).toHaveBeenCalledTimes(2);
    expect(root.querySelector("[role=alert]")).toBeNull();
    expect(find(".empty h2").textContent).toBe("還沒有研究工單");
    expect(find("#composer-slot").hidden).toBe(false);
  } finally { dispose(); }
});

it("retains unresolved descendants, filter and folds, lists sub-tickets under the questions, and matches only actual queue IDs", async () => {
  const rows = [
    row("T-01", { state: "待審視", assigned: { worker: "Codex", taskId: "real" } }),
    row("T-02", { parentId: "T-01", state: "已解", judgement: true, answer: answer(null) }),
    row("T-03", { parentId: "T-02", assigned: { worker: "Codex helper", taskId: "job" } }),
    row("T-04", { topic: "__proto__", state: "執行中" }),
  ];
  const { root, find, click, item, dispose } = await mountPanel(rows, method =>
    method === "workerCapacity" ? { limit: null, running: 7, queuedTaskIds: ["job", "other"] } : null);
  try {
    // The question tree (the list opens grouped by state), with the 有結論 tickets hidden.
    click("切換檢視 · 依狀態");
    item("問題樹");
    click("隱藏有結論工單");
    // Every question of T-01 is answered: its worker is in the report's 工作紀錄.
    click("工作紀錄");
    expect(find("#pop").textContent).toContain("主 bot 指派 Codex");
    expect(find(".ask").textContent).toContain("再問");
    expect(find(".ask").textContent).toContain("開子工單");
    expect(find(".children").textContent).toContain("T-03");
    expect(find(".list").textContent).not.toContain("T-02");
    click("收合T-01 的接續工單");
    rows[3] = { ...rows[3]!, text: "Another topic" };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".list").textContent).not.toContain("T-03");
    click("展開T-01 的接續工單");
    click("依主題篩選");
    item("constructor");
    expect(find(".list").textContent).not.toContain("T-04");
    click("清除主題篩選");
    // The parent lists its sub-tickets (an old judgement child too) with their state; a click opens one.
    expect(find(".subq").textContent).toContain("T-02");
    expect(find(".subq .state").textContent).toBe("已解");
    // An old judgement child has no report: its answer is not "in the report".
    expect(find(".subq .qa-ans").textContent).toBe("沒有一行答案");
    find(".subq").click();
    expect(find(".meta").textContent).toContain("T-02");
    expect(find(".qa-head .origin").textContent).toContain("T-01");
    expect(find(".no-report").textContent).toContain("這張工單沒有附上報告");
    find(".parent").click();
    expect(find(".meta .id").textContent).toBe("T-01");
    click("隱藏有結論工單");
    click("Worker 執行中 7，上限 ∞，排隊中 2");
    expect(find("#pop").textContent).toContain("T-03");
    expect(find("#pop").textContent).not.toContain("T-01");
    item("T-03");
    expect(find(".pg-line").textContent).toContain("Codex helper");
    expect(root.querySelector(".pg-line [data-engine]")).toBeNull();
    click("切換檢視 · 問題樹");
    item("未解聚焦");
    expect([...root.querySelectorAll(".lane h2")].map(title => title.textContent)).toEqual(["待我審視1", "規劃中0", "執行中2"]);
    click("顯示已解工單");
    item("T-02", ".lane.solved button");
    expect(find('[aria-label="返回工單列表"] path').getAttribute("d")).toBe(chromeIconPaths.chevronLeft);
    click("返回工單列表");
    expect(find(".lanes").hidden).toBe(false);
  } finally { dispose(); }
});

it("keeps drafts per target, respects IME and Shift, and deduplicates button and Enter retries of a question", async () => {
  const rows = [row("T-01", { state: "待審視" })];
  const sends: Ask[] = [];
  const { root, input, type, enter, click, item, find, dispose } = await mountPanel(rows, (method, { question: asked }) => {
    if (method === "submit") throw new Error("a question must not create a ticket");
    if (method !== "ask") return null;
    sends.push(asked!);
    if (sends.length === 1) throw new Error("送出失敗");
    rows[0] = { ...rows[0]!, questions: [question({ requestId: asked!.requestId, text: asked!.text, delivery: "sending" })] };
    return rows[0];
  });
  try {
    expect(input.maxLength).toBe(4000);
    // One text box: under the questions while a ticket is open, at the bottom for a new ticket.
    expect(input.closest(".ask")).not.toBeNull();
    expect(input.placeholder).toBe("在這張工單再問一題…");
    type("可以\n照這版");
    click("開新工單");
    expect(input.value).toBe("");
    expect(input.closest(".composer")).not.toBeNull();
    click("工單類型 · 不懂的問題");
    item("想測的想法");
    type("Root draft");
    item("T-01", ".ticket-row");
    expect(input.value).toBe("可以\n照這版");
    expect(input.closest(".ask")).not.toBeNull();
    expect(enter({ isComposing: true })).toBe(true);
    expect(enter({ keyCode: 229 })).toBe(true);
    expect(enter({ shiftKey: true })).toBe(true);
    expect(sends).toHaveLength(0);
    item("再問", ".ask button");
    enter();
    expect(input.readOnly).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(find("#notice").textContent).toBe("送出失敗");
    expect(sends).toHaveLength(1);
    click("開新工單");
    expect(input.value).toBe("Root draft");
    expect(root.querySelector('[aria-label="工單類型 · 想測的想法"]')).not.toBeNull();
    item("T-01", ".ticket-row");
    enter();
    enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
    expect(sends[1]).toEqual({ requestId: expect.any(String), id: "T-01", text: "可以\n照這版" });
    expect(input.value).toBe("");
    expect(input.readOnly).toBe(false);
    expect(find(".meta .id").textContent).toBe("T-01");
    expect(find(".q.open-q").textContent).toContain("照這版");
  } finally { dispose(); }
});

it("asks again on the same ticket: the question walks 已送出 → 已答, and its answer's chips jump the report to their sections", async () => {
  const report = '<h1>μ 估計仍偏高</h1><section id="s1"><h2>偏差從哪來</h2><p>暖機</p></section>'
    + '<section id="s2"><h2>等你決定</h2><p>重跑？</p></section>';
  const rows = [row("T-01", {
    reportPath: ".bot/tickets/T-01/report.html", assigned: { worker: "Codex", taskId: "job" },
    answer: answer("μ 偏高來自暖機樣本。", [{ section: "s1", rev: 1 }]), sections: [section("s1", "偏差從哪來", [[1, 1]])],
    steps: [{ step: "2/2", note: "建議先排除暖機樣本", at: "2026-12-12T00:02:00Z", q: 1 }],
  })];
  const { root, call, find, click, type, enter, dispose } = await mountPanel(rows, (method, { question: asked }) => {
    if (method === "report") return report;
    if (method !== "ask") return null;
    rows[0] = { ...rows[0]!, questions: [question({ requestId: asked!.requestId, text: asked!.text, delivery: "sending" })] };
    return rows[0];
  });
  const q = (n: number) => [...root.querySelectorAll<HTMLElement>(".q")].find(node => node.querySelector(".qn")?.textContent === "Q" + n)!;
  try {
    expect(find(".statepick .state").textContent).toBe("等你");
    expect(find(".board").firstElementChild).toBe(find(".qa"));
    expect(q(1).classList.contains("latest")).toBe(true);
    expect(q(1).querySelector(".ans .words")!.textContent).toBe("μ 偏高來自暖機樣本。");
    expect(q(1).querySelector('.chip[data-section="s1"]')!.textContent).toBe("§1偏差從哪來");
    type("那現在 μ 的估計還差哪裡了");
    enter();
    enter();
    await vi.advanceTimersByTimeAsync(0);
    // No new ticket and no jump: Q2 is asked on T-01 and walks its stages above the same report.
    expect(call.mock.calls.filter(([method]) => method === "ask")).toHaveLength(1);
    expect(call.mock.calls.some(([method]) => method === "submit")).toBe(false);
    expect(find(".meta .id").textContent).toBe("T-01");
    expect(find(".statepick .state").textContent).toBe("進行中");
    expect(q(2).classList.contains("open-q")).toBe(true);
    expect(q(2).querySelector(".qt")!.textContent).toBe("那現在 μ 的估計還差哪裡了");
    expect(q(2).querySelector(".flowline .on")!.textContent).toBe("已送出");
    expect(q(2).querySelector(".flowline")!.textContent).toContain("等待主 bot 接收");
    // Q1's sections are now the latest question's: shaded once, then the frame stays while nothing in it changes.
    const frame = root.querySelector("iframe")!;

    rows[0] = { ...rows[0]!, questions: [{ ...rows[0]!.questions[0]!, delivery: "sent" }] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(q(2).querySelector(".flowline .on")!.textContent).toBe("主 bot 收到");
    expect(q(2).querySelector(".flowline .dot.done")!.nextElementSibling?.textContent).toBe("已送出");

    rows[0] = { ...rows[0]!, steps: [...rows[0]!.steps, { step: "1/2", note: "拆解偏差來源", at: "2026-12-12T00:04:00Z", q: 2 }] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(q(2).querySelector(".flowline .on")!.textContent).toBe("研究中");
    expect(q(2).querySelector(".pg-steps")!.textContent).toContain("拆解偏差來源");
    expect(q(2).querySelector(".pg-steps")!.textContent).not.toContain("建議先排除暖機樣本");
    expect(find(".upd").textContent).toBe("報告更新中 · Q2");
    expect(root.querySelector("iframe")).toBe(frame);

    // Answered: Q2 holds the one-line answer; Q1 folds, and its chip says the section changed after Q1 cited it.
    rows[0] = {
      ...rows[0]!,
      questions: [{ ...rows[0]!.questions[0]!, answer: answer("差在兩處：暖機前 200 步把均值拉高約 6 點。", [{ section: "s1", rev: 2 }, { section: "s2", rev: 1 }]) }],
      sections: [section("s1", "偏差從哪來", [[1, 1], [2, 2]]), section("s2", "等你決定", [[1, 2]])],
    };
    await vi.advanceTimersByTimeAsync(2500);
    expect(root.querySelector(".upd")).toBeNull();
    expect(find(".statepick .state").textContent).toBe("等你");
    expect(q(2).classList.contains("latest")).toBe(true);
    expect(q(2).querySelector(".ans .words")!.textContent).toBe("差在兩處：暖機前 200 步把均值拉高約 6 點。");
    expect([...q(2).querySelectorAll(".chip")].map(chip => chip.textContent)).toEqual(["§1偏差從哪來", "§2等你決定"]);
    expect(q(2).querySelector(".stale")).toBeNull();
    expect(q(1).classList.contains("fold")).toBe(true);
    const stale = q(1).querySelector<HTMLElement>('.chip[data-section="s1"]')!;
    expect(stale.querySelector(".stale")!.textContent).toBe("已更新");
    expect(stale.title).toContain("Q2 又改過這段");
    // The report tags each section with the question that last changed it.
    const marked = root.querySelector("iframe")!;
    expect(marked).not.toBe(frame);
    expect(marked.getAttribute("sandbox")).toBe("allow-scripts");
    const style = new DOMParser().parseFromString(marked.srcdoc, "text/html").querySelector("style[data-ticket-marks]")!.textContent!;
    expect(style).toContain('content:"Q2 更新"');
    expect(style).toContain('content:"Q2 新增"');
    expect(style).toContain(":target,[data-ticket-hit]{");
    await vi.advanceTimersByTimeAsync(2500);
    expect(root.querySelector("iframe")).toBe(marked);

    // A chip asks the report where its section is, and the page scrolls there: the report is never navigated.
    const posted = vi.spyOn(marked.contentWindow!, "postMessage").mockImplementation(() => {});
    const page = find("#messages"), scrolls: ScrollToOptions[] = [];
    page.scrollTo = ((options: ScrollToOptions) => { scrolls.push(options); }) as typeof page.scrollTo;
    page.getBoundingClientRect = () => rect(0, 600);
    marked.getBoundingClientRect = () => rect(400, 900);
    q(2).querySelector<HTMLElement>('.chip[data-section="s2"]')!.click();
    expect(posted.mock.calls).toEqual([[{ type: "botling.report-jump", id: "s2" }, "*"]]);
    fromFrame(marked, { type: "botling.report-at", id: "s2", top: 300 });
    expect(scrolls).toEqual([{ top: 690, behavior: "smooth" }]);
    expect(root.querySelector("iframe")).toBe(marked);

    // A click unfolds an older question; reading mode hides the questions.
    q(1).click();
    expect(q(1).classList.contains("fold")).toBe(false);
    click("收合 Q1");
    expect(q(1).classList.contains("fold")).toBe(true);
    click("展開閱讀報告");
    expect(find(".qa").hidden).toBe(true);
    click("回到工單");
    expect(find(".qa").hidden).toBe(false);
  } finally { dispose(); }
});

it("opens a sub-ticket from a question or a report section, stays on the parent, and lists it after that question", async () => {
  const report = '<section id="s1"><h2>偏差從哪來</h2></section><section id="s3"><h2>濾波的邊界</h2></section>';
  const rows = [row("T-01", {
    reportPath: ".bot/tickets/T-01/report.html", answer: answer("暖機。", [{ section: "s1", rev: 1 }]),
    questions: [question({ text: "邊界怎麼處理？", answer: answer("見 §3", [{ section: "s3", rev: 1 }]) })],
    sections: [section("s1", "偏差從哪來", [[1, 1]]), section("s3", "濾波的邊界", [[1, 2]])],
  })];
  const submissions: Submission[] = [];
  const { root, call, find, click, item, type, enter, dispose } = await mountPanel(rows, (method, params) => {
    if (method === "report") return report;
    if (method !== "submit") return null;
    submissions.push(params.submission!);
    const child = row("T-0" + (rows.length + 1), { ...params.submission!, delivery: "sent" });
    rows.push(child);
    return child;
  });
  try {
    // ⑂ beside Q1: the next 開子工單 records Q1 as where it came from; × takes that back.
    click("從 Q1 開子工單");
    expect(find(".forktag").hidden).toBe(false);
    expect(find(".forktag").textContent).toBe("從 Q1 分出「Question T-01」");
    expect(root.querySelector("textarea")!.placeholder).toContain("從 Q1 分出");
    click("不從這裡分出");
    expect(find(".forktag").hidden).toBe(true);
    click("從 Q1 開子工單");
    type("先比濾波前後的邊界");
    enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(submissions).toEqual([{ requestId: expect.any(String), text: "先比濾波前後的邊界", type: "不懂的問題", parentId: "T-01", origin: { q: 1 } }]);
    expect(call.mock.calls.some(([method]) => method === "ask")).toBe(false);
    expect(find(".meta .id").textContent).toBe("T-01");
    expect(find("#notice").textContent).toBe("T-02 已送出");
    expect(find(".forktag").hidden).toBe(true);
    const order = () => [...find(".qa").querySelectorAll(".q, .subq")]
      .map(node => node.classList.contains("subq") ? node.querySelector(".id")!.textContent : node.querySelector(".qn")!.textContent);
    expect(order()).toEqual(["Q1", "T-02", "Q2"]);
    expect(find(".subq").textContent).toContain("先比濾波前後的邊界");
    expect(find(".qa-head").textContent).toContain("1 張子工單");

    // The report's section menu: a jump and a ⑂ per section.
    click("報告段落：點一下跳到該段，⑂ 從該段開子工單");
    expect([...root.querySelectorAll("#pop .secrow .sec")].map(node => node.textContent)).toEqual(["§1", "§3"]);
    click("從 §3 開子工單");
    expect(find(".forktag").textContent).toBe("從 §3 分出「濾波的邊界」");
    type("邊界效應有多大？");
    item("開子工單", ".ask button");
    await vi.advanceTimersByTimeAsync(0);
    expect(submissions[1]).toMatchObject({ parentId: "T-01", origin: { section: "s3" }, type: "不懂的問題" });
    // A sub-ticket from a section comes after the questions and names its section.
    expect(order()).toEqual(["Q1", "T-02", "Q2", "T-03"]);
    expect(root.querySelectorAll(".subq")[1]!.querySelector(".from")!.textContent).toBe("從 §3");

    // The sub-ticket says where it came from, and leads back.
    find(".subq").click();
    expect(find(".meta .id").textContent).toBe("T-02");
    expect(find(".qa-head .origin").textContent).toBe("從 T-01 Q1「Question T-01」分出來");
    expect(find(".parent").textContent).toContain("T-01");
    expect(find(".parent").textContent).toContain("Q1");
    find(".qa-head .origin").click();
    expect(find(".meta .id").textContent).toBe("T-01");
  } finally { dispose(); }
});

it("derives the state from the questions; the user marks 已解, never while a question is open, and opens it again", async () => {
  const rows = [row("T-01", { state: "待審視" })];
  const { root, call, find, click, item, type, enter, dispose } = await mountPanel(rows, (method, params) => {
    if (method === "solve") return rows[0] = { ...rows[0]!, solvedAt: AT };
    if (method === "reopen") return rows[0] = { ...rows[0]!, solvedAt: null };
    if (method === "ask") {
      return rows[0] = { ...rows[0]!, solvedAt: null, questions: [question({ requestId: params.question!.requestId, text: params.question!.text })] };
    }
    return null;
  });
  const state = "狀態會自動判斷；點開可標為已解或重新開啟";
  try {
    expect(find(".statepick .state").textContent).toBe("等你");
    click(state);
    expect(find("#pop .rule.now").textContent).toContain("每一題都答了");
    item("標為已解");
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledWith("solve", { botId: "project", id: "T-01" });
    expect(find(".statepick .state").textContent).toBe("有結論");
    expect(find("#notice").textContent).toBe("T-01 已標為已解");
    expect(root.querySelector("textarea")!.placeholder).toBe("再問一題會重新開啟這張工單…");
    click("重新開啟");
    await vi.advanceTimersByTimeAsync(0);
    expect(find(".statepick .state").textContent).toBe("等你");
    click("標為已解");
    await vi.advanceTimersByTimeAsync(0);
    expect(find(".statepick .state").textContent).toBe("有結論");
    // Asking again opens the ticket; while a question is open it cannot be marked 已解.
    type("還有一題");
    enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(find(".statepick .state").textContent).toBe("進行中");
    expect(root.querySelector('[aria-label="標為已解"]')).toBeNull();
    click(state);
    const solve = [...root.querySelectorAll<HTMLButtonElement>("#pop button")].find(node => node.textContent?.includes("標為已解"))!;
    expect(solve.disabled).toBe(true);
    expect(find("#pop").textContent).toContain("Q2 還在研究，答完才能標為已解。");
  } finally { dispose(); }
});

it("folds answered questions, keeps four rows in view behind 「更早的 N 題」, and shows a long answer in full on request", async () => {
  const long = "答".repeat(100);
  const rows = [row("T-01", {
    answer: answer(null), reportPath: ".bot/tickets/T-01/report.html",
    questions: Array.from({ length: 5 }, (_, i) => question({ text: "第 " + (i + 2) + " 題", answer: answer(i === 4 ? long : "短答 " + (i + 2)) })),
  })];
  const { root, find, item, dispose } = await mountPanel(rows);
  const shown = () => [...root.querySelectorAll(".q .qn")].map(node => node.textContent);
  try {
    expect(shown()).toEqual(["Q3", "Q4", "Q5", "Q6"]);
    expect(find(".older").textContent).toBe("更早的 2 題Q1–Q2");
    expect(root.querySelectorAll(".q.fold")).toHaveLength(3);
    expect(find(".q.latest .ans .words").textContent).toBe(long);
    item("全文", ".q.latest button");
    expect(find(".q.latest .ans .words").classList.contains("full")).toBe(true);
    expect(root.querySelector(".more-ans")).toBeNull();
    find(".older").click();
    expect(shown()).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6"]);
    // An answer from before one-line answers lives in the report.
    expect(find(".q.fold .qa-ans").textContent).toBe("答案在報告裡");
    expect(find(".qa-head .older").textContent).toContain("收起舊題");
    find(".qa-head .older").click();
    expect(shown()).toEqual(["Q3", "Q4", "Q5", "Q6"]);
  } finally { dispose(); }
});

it("marks only well-formed section ids and tags in the report frame, and always outlines the section it jumps to", () => {
  const html = '<section id="s1"><h2>A</h2></section>';
  const style = (marks: ReportMarks) =>
    new DOMParser().parseFromString(reportDocument(html, marks), "text/html").querySelector("style[data-ticket-marks]")!.textContent!;
  const css = style([
    { id: "s1", text: "Q1 新增", latest: false },
    { id: 'x"]{}body{display:none}', text: "Q2 更新", latest: true },
    { id: "s2", text: 'Q2 更新"}body{display:none}{x:"', latest: true },
  ]);
  expect(css).toContain('[id="s1"]');
  expect(css).not.toContain('[id="s2"]');
  expect(css).not.toContain("display:none");
  expect(css).toContain(":target,[data-ticket-hit]{");
  expect(reportDocument(html, [])).toBe(reportDocument(html));
  expect(style([])).not.toContain("[id=");
});

it("marks the latest question's sections with their tag alone: the section looks like every other section", () => {
  const html = '<section id="s1"><h2>A</h2><p>x</p></section><section id="s2"><h2>B</h2></section>';
  const css = new DOMParser().parseFromString(reportDocument(html, [{ id: "s1", text: "Q2 更新", latest: true }, { id: "s2", text: "Q1 新增", latest: false }]),
    "text/html").querySelector("style[data-ticket-marks]")!.textContent!;
  const rules = parseCssRules(css);
  // The tag stays, in the link colour for the latest question.
  expect(declarations(rules, '[id="s1"] > :is(h1,h2,h3,h4,summary):not(:is(h1,h2,h3,h4,summary) ~ :is(h1,h2,h3,h4,summary))::after').get("content")).toBe('"Q2 更新"');
  // No box, left bar or tint on the section itself.
  expect(rules.filter(rule => rule.selectors.includes('[id="s1"]'))).toEqual([]);
  expect(css).not.toContain("box-shadow");
});

it("grows the report frame to its content: the page is the one scroll area, and a click is the report's own", async () => {
  const report = '<section id="s1"><h2>一</h2><p>內容</p></section><section id="s2"><h2>二</h2></section>';
  const rows = [row("T-01", {
    reportPath: ".bot/tickets/T-01/report.html", answer: answer("答", [{ section: "s2", rev: 1 }]),
    sections: [section("s1", "一", [[1, 1]]), section("s2", "二", [[1, 1]])],
  })];
  const { root, find, click, dispose } = await mountPanel(rows, method => method === "report" ? report : null);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const rules = parseCssRules(root.querySelector("style")!.textContent!);
    // The board grows with what it holds; nothing sizes the report to the view, and no rule holds the mouse off it.
    expect(declarations(rules, ".board.has-report").get("flex")).toBe("none");
    expect(declarations(rules, ".has-report .bot-column").get("flex")).toBe("none");
    expect(declarations(rules, "#messages").get("overflow")).toBe("auto");
    expect(declarations(rules, "#messages").has("container-type")).toBe(false);
    expect(declarations(rules, ".frame").get("flex")).toBe("none");
    expect(declarations(rules, ".frame").has("height")).toBe(false);
    expect(declarations(rules, ".frame iframe").has("height")).toBe(false);
    expect(root.querySelector("style")!.textContent).not.toMatch(/cqh|\.held/);
    expect(rules.some(rule => rule.selectors.some(selector => selector.includes(".frame")) && rule.decls.has("pointer-events"))).toBe(false);

    const frame = find(".frame"), iframe = find(".frame iframe") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    // The measurer in the frame says the content's height: the frame takes it, and follows it both ways.
    fromFrame(iframe, { type: "botling.report-height", height: 1799.4 });
    expect(iframe.style.height).toBe("1800px");
    fromFrame(iframe, { type: "botling.report-height", height: 2400 });
    expect(iframe.style.height).toBe("2400px");
    fromFrame(iframe, { type: "botling.report-height", height: 900 });
    expect(iframe.style.height).toBe("900px");
    // Only that frame's own window, from its opaque origin, with a finite height; a huge one is held to the most.
    fromFrame(iframe, { type: "botling.report-height", height: 50 }, "null", window);
    fromFrame(iframe, { type: "botling.report-height", height: 50 }, "null", null);
    fromFrame(iframe, { type: "botling.report-height", height: 50 }, "https://example.invalid");
    for (const height of [Number.NaN, Number.POSITIVE_INFINITY, -1, "50", null]) fromFrame(iframe, { type: "botling.report-height", height });
    fromFrame(iframe, { type: "other", height: 50 });
    fromFrame(iframe, null);
    fromFrame(iframe, "botling.report-height");
    expect(iframe.style.height).toBe("900px");
    fromFrame(iframe, { type: "botling.report-height", height: 1e9 });
    expect(iframe.style.height).toBe(REPORT_MAX_HEIGHT + "px");
    fromFrame(iframe, { type: "botling.report-height", height: 900 });

    // A click in the report selects text or follows its link: the page does not scroll for it and the frame is never held.
    const page = find("#messages"), scrolls: ScrollToOptions[] = [];
    page.scrollTo = ((options: ScrollToOptions) => { scrolls.push(options); }) as typeof page.scrollTo;
    frame.click();
    page.dispatchEvent(new Event("scroll"));
    // A position the frame says without being asked moves nothing.
    fromFrame(iframe, { type: "botling.report-at", id: "s2", top: 300 });
    expect(scrolls).toEqual([]);
    expect(frame.classList.contains("held")).toBe(false);
    // Reading mode keeps the content-tall frame; the page still scrolls.
    click("展開閱讀報告");
    expect(find(".qa").hidden).toBe(true);
    expect(find(".frame iframe")).toBe(iframe);
    expect(iframe.style.height).toBe("900px");
  } finally { dispose(); }
});

it("keeps the report frame sandboxed: scripts only (an opaque origin), and its policy runs the measurer alone", () => {
  const frame = reportFrame('<h1>x</h1><script>parent.postMessage("leak","*")</script><p onclick="run()">y</p>');
  expect(REPORT_SANDBOX).toBe("allow-scripts");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("sandbox")!.split(/\s+/)).toEqual(["allow-scripts"]);
  // The policy names one script source, the measurer's own hash; nothing else runs, inline handlers neither.
  const directives = new Map(CSP.split("; ").map(part => [part.split(" ")[0]!, part.split(" ").slice(1)]));
  expect(directives.get("default-src")).toEqual(["'none'"]);
  expect(directives.get("script-src")).toEqual([`'${FIT_SCRIPT_HASH}'`]);
  expect(FIT_SCRIPT_HASH).toBe("sha256-" + createHash("sha256").update(FIT_SCRIPT, "utf8").digest("base64"));
  for (const name of ["script-src-elem", "script-src-attr", "connect-src", "worker-src"]) expect(directives.has(name)).toBe(false);
  expect(CSP).not.toMatch(/unsafe-eval|unsafe-hashes|strict-dynamic|\*/);
  expect(directives.get("frame-src")).toEqual(["'none'"]);
  expect(directives.get("form-action")).toEqual(["'none'"]);
  expect(directives.get("base-uri")).toEqual(["'none'"]);
  // The policy comes before the one script; the report's own script and handler are gone.
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  const meta = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')!;
  expect(meta.getAttribute("content")).toBe(CSP);
  expect([...doc.querySelectorAll("script")].map(script => script.textContent)).toEqual([FIT_SCRIPT]);
  expect(meta.compareDocumentPosition(doc.querySelector("script")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(doc.querySelector("[onclick]")).toBeNull();
  expect(frame.srcdoc).not.toContain("leak");
});

it("measures the report in the frame and answers a jump from the panel only", () => {
  const doc = new DOMParser().parseFromString(reportDocument('<section id="s1"><h2>A</h2></section><section id="s2"><h2>B</h2></section>'), "text/html");
  let tall = 700;
  doc.documentElement.getBoundingClientRect = () => rect(0, tall);
  const frame = runMeasurer(doc, 40);
  // It watches the root (and the body once there is one) and says the content's height on each change and on load.
  expect(frame.observed).toEqual([doc.documentElement]);
  frame.on("DOMContentLoaded");
  expect(frame.observed).toEqual([doc.documentElement, doc.body]);
  frame.resize();
  tall = 820.5;
  frame.on("load");
  expect(frame.posts).toEqual([{ type: "botling.report-height", height: 700 }, { type: "botling.report-height", height: 820.5 }]);
  // A body taller than its root (a report that holds its root at the frame's height) counts by the body.
  Object.defineProperty(doc.body, "scrollHeight", { value: 1500, configurable: true });
  frame.resize();
  expect(frame.posts.at(-1)).toEqual({ type: "botling.report-height", height: 1500 });
  // A jump: the section is outlined (the earlier one no longer) and its top, with the frame's own scroll, is said.
  doc.getElementById("s2")!.getBoundingClientRect = () => rect(300, 100);
  frame.on("message", { source: frame.parent, data: { type: "botling.report-jump", id: "s1" } });
  frame.on("message", { source: frame.parent, data: { type: "botling.report-jump", id: "s2" } });
  expect(frame.posts.slice(-2)).toEqual([{ type: "botling.report-at", id: "s1", top: 40 }, { type: "botling.report-at", id: "s2", top: 340 }]);
  expect([...doc.querySelectorAll("[data-ticket-hit]")].map(node => node.id)).toEqual(["s2"]);
  // Anyone but the panel, another kind, a missing section or an id that is no string: nothing.
  const count = frame.posts.length;
  frame.on("message", { source: {}, data: { type: "botling.report-jump", id: "s1" } });
  frame.on("message", { source: frame.parent, data: { type: "other", id: "s1" } });
  frame.on("message", { source: frame.parent, data: { type: "botling.report-jump", id: "s9" } });
  frame.on("message", { source: frame.parent, data: { type: "botling.report-jump", id: ["s1"] } });
  frame.on("message", { source: frame.parent, data: null });
  expect(frame.posts).toHaveLength(count);
  expect([...doc.querySelectorAll("[data-ticket-hit]")].map(node => node.id)).toEqual(["s2"]);
});

it("fits the frame to what its measurer says, stops content that grows with the frame itself, and jumps only when asked", () => {
  const frame = reportFrame("<h1>x</h1>");
  document.body.append(frame);
  const page = document.createElement("div"), scrolls: ScrollToOptions[] = [];
  page.scrollTo = ((options: ScrollToOptions) => { scrolls.push(options); }) as typeof page.scrollTo;
  page.scrollTop = 250;
  page.getBoundingClientRect = () => rect(50, 600);
  frame.getBoundingClientRect = () => rect(-100, 3000);
  const fitted = vi.fn();
  const view = watchReport(frame, page, fitted);
  const height = (value: number) => fromFrame(frame, { type: "botling.report-height", height: value });
  height(500);
  expect(frame.style.height).toBe("500px");
  expect(fitted).toHaveBeenCalledTimes(1);
  height(500);
  expect(fitted).toHaveBeenCalledTimes(1);
  // A negative height is no height: nothing is fitted.
  height(-1);
  expect(fitted).toHaveBeenCalledTimes(1);
  // Two late images: each growth is followed.
  height(700); height(760);
  expect(frame.style.height).toBe("760px");
  // A 100vh box: every fit grows it again by as much or more. It stops after a few steps instead of running away.
  for (let step = 1; step <= 50; step++) height(760 + step * 40);
  const stopped = parseInt(frame.style.height);
  expect(stopped).toBeGreaterThan(760);
  expect(stopped).toBeLessThan(1000);
  // A new width (the window or panel resized) rewraps the text: the frame follows the report's growths again.
  // (A narrowing drag: one more line at each width, as many steps as stopped the 100vh box.)
  for (const next of [1400, 1440, 1480, 1520]) {
    Object.defineProperty(frame, "clientWidth", { value: 2000 - next, configurable: true });
    height(next);
  }
  expect(frame.style.height).toBe("1520px");
  // A new document in the frame is fitted afresh.
  frame.dispatchEvent(new Event("load"));
  height(300);
  expect(frame.style.height).toBe("300px");

  // A jump posts the section id to the frame alone; its answer scrolls the page to the section, 10px above it.
  const posted = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
  expect(view.jump("s2")).toBe(true);
  expect(posted.mock.calls).toEqual([[{ type: "botling.report-jump", id: "s2" }, "*"]]);
  fromFrame(frame, { type: "botling.report-at", id: "s2", top: 1200 }, "null", window);
  fromFrame(frame, { type: "botling.report-at", id: "s1", top: 1200 });
  fromFrame(frame, { type: "botling.report-at", id: "s2", top: Number.NaN });
  expect(scrolls).toEqual([]);
  expect(view.jump("s2")).toBe(true);
  fromFrame(frame, { type: "botling.report-at", id: "s2", top: 1200 });
  expect(scrolls).toEqual([{ top: 250 + 1200 - 100 - 50 - 10, behavior: "smooth" }]);
  // Answered once: the same answer again moves nothing. Never above the page's top.
  fromFrame(frame, { type: "botling.report-at", id: "s2", top: 1200 });
  expect(scrolls).toHaveLength(1);
  view.jump("s1");
  fromFrame(frame, { type: "botling.report-at", id: "s1", top: 0 });
  expect(scrolls[1]).toEqual({ top: 90, behavior: "smooth" });
  page.scrollTop = 0;
  view.jump("s1");
  fromFrame(frame, { type: "botling.report-at", id: "s1", top: 0 });
  expect(scrolls[2]).toEqual({ top: 0, behavior: "smooth" });
  // Only a section id is asked for.
  posted.mockClear();
  for (const id of ["", "2", "s1#x", "javascript:alert(1)", "a b", "../x", "s1?x"]) expect(view.jump(id)).toBe(false);
  expect(posted).not.toHaveBeenCalled();
  // Stopped, or the frame taken off the page: its messages count no more.
  view.stop();
  height(640);
  expect(frame.style.height).toBe("300px");
  const again = watchReport(frame, page);
  frame.remove();
  height(640);
  expect(frame.style.height).toBe("300px");
  expect(again.jump("s1")).toBe(false);
  again.stop();
});

/** The elements the frame's 「Qn 新增／更新」 tags land on: the mark style's `::after` selectors, run in the document. */
function taggedHeadings(html: string, marks: ReportMarks) {
  const doc = new DOMParser().parseFromString(reportDocument(html, marks), "text/html");
  const style = doc.querySelector("style[data-ticket-marks]")!.textContent!;
  const selectors = style.split("}").filter(rule => rule.includes("::after")).map(rule => rule.slice(0, rule.indexOf("{")).replace(/::after/g, ""));
  return selectors.map(selector => [...doc.querySelectorAll(selector)].map(node => node.closest("[id]")!.id + ":" + node.localName));
}

it("tags one heading per marked section, the same one the chips are titled by", () => {
  const mark = (id: string) => ({ id, text: "Q1 新增", latest: false });
  // Sections that hold an h2 and a nested <details><summary>: only the h2 is tagged and names the chip.
  const template = ["s1", "s2", "s3"].map(id => `<section id="${id}"><h2>Title ${id}</h2><p>Claim</p>`
    + `<details><summary>Evidence ${id}</summary><code>run.log</code></details></section>`).join("");
  expect(taggedHeadings(template, ["s1", "s2", "s3"].map(mark))).toEqual([["s1:h2"], ["s2:h2"], ["s3:h2"]]);
  const doc = new DOMParser().parseFromString(template, "text/html");
  const titles = sectionTitles(template);
  for (const id of ["s1", "s2", "s3"]) expect(titles.get(id)).toBe(doc.querySelector("#" + id + " > h2")!.textContent!.trim());
  // First direct-child heading, whatever its tag; a nested one is never the title.
  const html = '<section id="a"><div><h2>nested</h2></div><details><summary>evidence</summary></details><h3>A title</h3><h2>later</h2></section>'
    + '<details id="d"><summary>D title</summary><h2>inside</h2></details>';
  expect(taggedHeadings(html, [mark("a"), mark("d")])).toEqual([["a:h3"], ["d:summary"]]);
  expect([...sectionTitles(html)]).toEqual([["a", "A title"], ["d", "D title"]]);
});

it("tags each section with the question that last changed it, shades only the latest question's, and says when a cite is 已更新", () => {
  const ticket = row("T-01", {
    answer: answer(), questions: [question({ answer: answer() })],
    sections: [section("s1", "A", [[1, 1], [2, 2]]), section("s2", "B", [[1, 1]]), { ...section("s3", "C", [[1, 2]]), hash: null },
      section("s4", "D", [[1, null]])],
  });
  expect(reportMarks(ticket)).toEqual([{ id: "s1", text: "Q2 更新", latest: true }, { id: "s2", text: "Q1 新增", latest: false }]);
  // With one question nothing is shaded.
  expect(reportMarks(row("T-02", { answer: answer(), sections: [section("s1", "A", [[1, 1]])] })))
    .toEqual([{ id: "s1", text: "Q1 新增", latest: false }]);
  // A cite is 已更新 when its section changed after it, or left the report; it names the questions that changed it.
  expect(citeState(ticket.sections[0], 1)).toEqual({ stale: true, removed: false, by: [2] });
  expect(citeState(ticket.sections[0], 2)).toEqual({ stale: false, removed: false, by: [] });
  expect(citeState(ticket.sections[2], 1)).toEqual({ stale: true, removed: true, by: [] });
  // A section the ticket does not know: nothing is known before it tracks sections; once it does, it left the report.
  expect(citeState(undefined, 1)).toEqual({ stale: false, removed: false, by: [] });
  expect(citeState(undefined, 1, true)).toEqual({ stale: true, removed: true, by: [] });
});

it("brings back a stored scroll below the loading report once the frame has grown, unless the user moved first", async () => {
  const kept = new Map<string, unknown>([["lastTicket:project", { id: "T-02", focus: false, reading: false, top: 900, quote: 0 }]]);
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const rows = [row("T-01"), row("T-02", { reportPath: ".bot/tickets/T-02/report.html" })];
  const restore = clampedScroll();
  const panel = await mountPanel(rows, method => method === "report" ? "<h1>Report</h1>" : null, storage);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const page = panel.find("#messages"), iframe = panel.find(".frame iframe") as HTMLIFrameElement;
    expect(panel.find(".meta .id").textContent).toBe("T-02");
    // Before the report has its height the page cannot reach 900: it stops short, and that is not stored as the place.
    expect(page.scrollTop).toBe(200);
    page.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("lastTicket:project")).toMatchObject({ id: "T-02", top: 900 });
    fromFrame(iframe, { type: "botling.report-height", height: 1500 });
    expect(page.scrollTop).toBe(900);
    // The user scrolls: a later growth of the report leaves the page where they put it.
    page.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
    scrollTo(page, 300);
    fromFrame(iframe, { type: "botling.report-height", height: 2500 });
    expect(iframe.style.height).toBe("2500px");
    expect(page.scrollTop).toBe(300);
  } finally { panel.dispose(); restore(); }
});

it("handles the narrow list, a failed first or later question, an uncertain result, and report recovery", async () => {
  vi.stubGlobal("innerWidth", 390);
  const rows = [row("T-01", { delivery: "failed" })];
  let missing = false;
  const { root, call, item, click, find, dispose } = await mountPanel(rows, (method, params) => {
    if (method === "retry") {
      if (params.requestId) return rows[0] = { ...rows[0]!, questions: [{ ...rows[0]!.questions[0]!, delivery: "uncertain" }] };
      return rows[0] = { ...rows[0]!, delivery: "uncertain" };
    }
    if (method === "report") {
      if (missing) return null;
      throw new Error("read error");
    }
    return null;
  });
  const retries = () => call.mock.calls.filter(([method]) => method === "retry");
  try {
    expect(find("main").hidden).toBe(true);
    expect(find(".ticket-row").textContent).toContain("Q1 尚未送達");
    item("T-01", ".ticket-row");
    expect(find("nav").hidden).toBe(true);
    expect(find(".flowline").textContent).toContain("主 bot 尚未收到工單");
    click("重新傳送");
    click("重新傳送");
    await vi.advanceTimersByTimeAsync(0);
    expect(retries()).toEqual([["retry", { botId: "project", id: "T-01" }]]);
    expect(find(".no-report").textContent).toContain("請查閱主 bot 的會話");
    expect(find("#notice").textContent).toBe("T-01 Q1：傳送結果未確認，請查閱主 bot 的會話");
    expect(root.querySelector('[aria-label="重新傳送"]')).toBeNull();
    // A later question is sent again by its own request id.
    rows[0] = { ...rows[0]!, delivery: "sent", answer: answer(), questions: [question({ delivery: "failed" })] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".q.open-q .flowline").textContent).toContain("主 bot 尚未收到這一題");
    click("重新傳送");
    await vi.advanceTimersByTimeAsync(0);
    expect(retries().at(-1)).toEqual(["retry", { botId: "project", id: "T-01", requestId: rows[0]!.questions[0]!.requestId }]);
    rows[0] = { ...rows[0]!, questions: [{ ...rows[0]!.questions[0]!, delivery: "sending" }] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".q.open-q .flowline").textContent).toContain("等待主 bot 接收");
    rows[0] = { ...rows[0]!, reportPath: ".bot/tickets/T-01/report.html" };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".frame").textContent).toContain("無法讀取報告");
    missing = true;
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".frame").textContent).toContain("找不到已附上的報告");
    click("返回工單列表");
    expect(find("nav").hidden).toBe(false);
  } finally { dispose(); }
});

it("reads a question's bar and time left from the pace of its steps, and gives none it cannot know", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 1, minute)).toISOString();
  const step = (value: string, minute: number) => ({ step: value, note: "n", at: at(minute), q: 1 });
  expect(progressOf([], null)).toMatchObject({ at: 0, total: 0, fraction: 0, until: null, took: null });
  // One step gives no pace; two do: 6 minutes a step, two steps left after 01:06.
  expect(progressOf([step("1/4", 0)], null)).toMatchObject({ at: 1, total: 4, fraction: 0.25, until: null });
  expect(progressOf([step("1/4", 0), step("2/4", 6)], null).until).toBe(Date.UTC(2026, 11, 12, 1, 18));
  expect(progressOf([step("1/4", 0), step("4/4", 6)], null)).toMatchObject({ fraction: 1, until: null });
  expect(progressOf([step("2/4", 0), step("2/4", 6)], null).until).toBeNull();
  expect(progressOf([step("1/4", 6), step("2/4", 0)], null).until).toBeNull();
  expect(progressOf([step("1/4", 0), step("2/4", 6)], at(30))).toMatchObject({ done: true, fraction: 1, until: null, took: 30 * 60_000 });
  // A new total restarts the pace: the worker's 1/5 after the coordinator's 1/4 is timed from 1/5, and a total that
  // just changed (4/5 → 5/7) gives no time left until a second step of the new plan; the time used counts from the first.
  expect(progressOf([step("1/4", 0), step("1/5", 1), step("2/5", 7)], null)).toMatchObject({
    until: Date.UTC(2026, 11, 12, 1, 25), since: Date.UTC(2026, 11, 12, 1, 0), fraction: 0.4 });
  expect(progressOf([step("1/5", 0), step("4/5", 6), step("5/7", 8)], null)).toMatchObject({ at: 5, total: 7, until: null });
  expect(progressOf([step("4/5", 6), step("5/7", 8), step("6/7", 10)], null).until).toBe(Date.UTC(2026, 11, 12, 1, 12));
  expect([left(Date.parse(at(20)), Date.parse(at(12))), left(Date.parse(at(12)) + 30_000, Date.parse(at(12))), left(Date.parse(at(12)), Date.parse(at(13)))])
    .toEqual([{ text: "剩約 8 分", late: false }, { text: "即將完成", late: false }, { text: "超過預估", late: true }]);
  expect([30_000, 12 * 60_000, 65 * 60_000, 120 * 60_000].map(span)).toEqual(["不到 1 分", "12 分", "1 小時 5 分", "2 小時"]);
  const now = Date.UTC(2026, 11, 12, 2, 0);
  expect([30_000, 3 * 60_000, 2 * 3_600_000, 4 * 86_400_000].map(ms => ago(new Date(now - ms).toISOString(), now)))
    .toEqual(["剛剛", "3 分鐘前", "2 小時前", "4 天前"]);
  // A step's label is its first sentence, cut near LABEL_CHARS characters but never inside a number or a word: a
  // number stays whole as written, a word too long to finish is left out.
  expect(shortNote("job 3538 完成 10,000 步。ebfd 訓練前後皆 308,992 bits")).toBe("job 3538 完成 10,000 步");
  expect(shortNote("20 頁均選 QP0，平均仍為 0.11331 bpp。Oracle 將 LPIPS 增幅壓到 +0.00012")).toBe("20 頁均選 QP0，平均仍為 0.11331…");
  expect(shortNote("交給 worker：凍結 v3b，只加 zero-init 文字殘差分支，網頁截圖訓練並評估")).toBe("交給 worker：凍結 v3b，只加 zero-init…");
  expect(shortNote("結果放在 https://example.com/very/long/path/to/the/result 這頁")).toBe("結果放在…");
  const plain = shortNote("一二三四五六七八九十".repeat(3));
  expect(Array.from(plain)).toHaveLength(LABEL_CHARS);
  expect(plain.endsWith("…")).toBe(true);
});

it("draws a step as a short label with an icon, its full note on hover and on a click, and the line named by its own words", () => {
  const note = "20 頁均選 QP0，平均仍為 0.11331 bpp。Oracle 將 LPIPS 增幅壓到 +0.00012，等待分頁 CER。";
  const steps = [
    { step: "4/5", note: "job 3538 完成", at: "2026-12-15T09:04:08Z", q: 1 },
    { step: "5/7", note: "加測 job 3539", at: "2026-12-15T09:06:02Z", q: 1 },
    { step: "6/7", note, at: "2026-12-15T09:08:37Z", q: 1 },
  ];
  const view = { key: "T-02:1", n: 1, steps, answeredAt: null, open: true, toggle: () => {}, pulse: false, waiting: "",
    worker: "w", taskId: "t", queued: false, live: null, now: Date.parse("2026-12-15T09:10:30Z") };
  const card = drawProgress(view);
  const rows = [...card.querySelectorAll<HTMLElement>(".pg-step")];
  expect(rows[0]!.querySelector(".pg-ic.done svg")).not.toBeNull();
  expect(rows[0]!.querySelector(".pg-ic")!.textContent).toBe("");
  expect(rows[1]!.querySelector(".pg-retotal")!.getAttribute("aria-label")).toBe("總步數 5 → 7");
  const current = rows[2]!;
  expect(current.classList.contains("now")).toBe(true);
  expect(current.querySelector(".note")!.textContent).toBe(shortNote(note));
  expect(current.title).toBe(note);
  expect(current.querySelector<HTMLElement>(".full")!.hidden).toBe(true);
  current.click();
  expect(current.querySelector<HTMLElement>(".full")!.hidden).toBe(false);
  expect(current.querySelector(".full")!.textContent).toBe(note);
  // The toggle carries no aria-label over its words (the time left and the step are read out); folded it says them.
  const folded = drawProgress({ ...view, open: false }).querySelector(".pg-line")!;
  expect(folded.hasAttribute("aria-label")).toBe(false);
  expect(folded.textContent).toContain("6/7");
  expect(folded.textContent).toContain("即將完成");
  expect(folded.querySelector(".pg-note")!.textContent).toBe(shortNote(note));
});

it("draws the live slot under an open question's steps only when a live source says something", () => {
  const steps = [{ step: "1/3", note: "讀資料", at: AT, q: 1 }];
  const base = {
    key: "T-01:1", n: 1, steps, answeredAt: null, open: true, toggle: () => {}, pulse: false, waiting: "",
    worker: "Codex", taskId: "job", queued: false, live: null,
  };
  expect(drawProgress(base).querySelector(".pg-live")).toBeNull();
  expect(drawProgress({ ...base, live: { lines: [], at: null } }).querySelector(".pg-live")).toBeNull();
  const lines = Array.from({ length: LIVE_LINES + 2 }, (_, i) => "line " + i);
  const slot = drawProgress({ ...base, live: { lines, at: AT, reading: "run.py --seed 3" } }).querySelector(".pg-live")!;
  expect(slot.querySelector("pre")!.textContent).toBe(lines.slice(-LIVE_LINES).join("\n"));
  expect(slot.querySelector(".reading")!.textContent).toBe("run.py --seed 3");
  expect(slot.querySelector("time")!.dataset.ago).toBe(AT);
  // Only what is being read still shows the slot; folded or answered, there is none.
  expect(drawProgress({ ...base, live: { lines: [], at: null, reading: "run.py" } }).querySelector(".pg-live pre")).toBeNull();
  expect(drawProgress({ ...base, live: { lines: [], at: null, reading: "run.py" } }).querySelector(".pg-live")).not.toBeNull();
  expect(drawProgress({ ...base, open: false, live: { lines, at: AT } }).querySelector(".pg-live")).toBeNull();
  expect(drawProgress({ ...base, answeredAt: AT, live: { lines, at: AT } }).querySelector(".pg-live")).toBeNull();
  // The live area (cells, then the live slot) comes first in the body, the steps under it; the bar says the step as written.
  const card = drawProgress({ ...base, live: { lines, at: AT } });
  expect(card.querySelector(".pg-body")!.firstElementChild!.className).toBe("pg-now");
  expect([...card.querySelector(".pg-now")!.children].map(node => node.className)).toEqual(["pg-kv", "pg-live"]);
  expect(card.querySelector(".pg-kv .pg-bar")!.getAttribute("title")).toBe("1/3");

  // A custom card takes the live area's place under the same line and over the same steps; a live push leaves it alone.
  // Answered, the default area is back.
  const own = document.createElement("iframe");
  const custom = drawProgress({ ...base, live: { lines, at: AT, best: "BA 75.8" }, custom: own });
  expect(custom.querySelector(".pg-now.custom")!.firstElementChild).toBe(own);
  expect(custom.querySelector(".pg-kv, .pg-live")).toBeNull();
  expect(custom.querySelector(".pg-line .pg-chip")!.textContent).toBe("研究中");
  expect(custom.querySelector(".pg-steps .pg-step.now")).not.toBeNull();
  patchLive(custom, "T-01:1", [{ source: "", label: null, live: { lines: ["more"], at: null, best: "BA 76.3" }, history: null }]);
  expect(custom.querySelector(".pg-live, .c-best")).toBeNull();
  expect(custom.querySelector(".pg-now")!.firstElementChild).toBe(own);
  const answered = drawProgress({ ...base, answeredAt: AT, custom: own });
  expect(answered.querySelector(".pg-now.custom")).toBeNull();
  expect(answered.querySelector(".pg-now .pg-kv")).not.toBeNull();
});

it("folds a question's progress to one line per ticket, folds it again once answered, and keeps its times moving between steps", async () => {
  const kept = new Map<string, unknown>();
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const rows = [row("T-01", { assigned: { worker: "Codex", taskId: "job" }, steps: [
    { step: "1/4", note: "讀資料", at: "2026-12-12T00:50:00Z", q: 1 }, { step: "2/4", note: "重跑基準", at: "2026-12-12T00:56:00Z", q: 1 },
  ] })];
  const first = await mountPanel(rows, () => null, storage, "project", "2026-12-12T01:00:00Z");
  const { root, find } = first;
  const line = () => find(".pg-line");
  let second: Awaited<ReturnType<typeof mountPanel>> | undefined;
  try {
    // Running: open, with every step (done, now, still to come), the time left at the steps' pace and the last step's age.
    expect(find(".q.open-q .pg").classList.contains("open")).toBe(true);
    expect(line().getAttribute("aria-expanded")).toBe("true");
    expect([...root.querySelectorAll(".pg-step")].map(step => step.className.replace("pg-step ", "")))
      .toEqual(["done", "now", "todo", "todo"]);
    const eta = find(".pg-eta");
    expect(eta.textContent).toBe("剩約 8 分");
    expect(find(".pg-line .pg-ago").textContent).toBe("4 分鐘前");
    // A minute of polls with nothing new moves both on, in place.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(find(".pg-eta")).toBe(eta);
    expect(eta.textContent).toBe("剩約 7 分");
    expect(find(".pg-line .pg-ago").textContent).toBe("5 分鐘前");

    line().click();
    expect(root.querySelector(".pg-body")).toBeNull();
    expect(line().getAttribute("aria-expanded")).toBe("false");
    expect(line().textContent).toContain("2/4");
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("progressOpen:project")).toEqual({ "T-01": { run: false } });
    line().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("progressOpen:project")).toEqual({ "T-01": { run: true } });
    // A redraw with no new step does not pulse; a new step does.
    expect(root.querySelector(".pg-dot.pulse")).toBeNull();
    rows[0] = { ...rows[0]!, steps: [...rows[0]!.steps, { step: "3/4", note: "比較", at: "2026-12-12T01:01:00Z", q: 1 }] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(root.querySelector(".pg-dot.pulse")).not.toBeNull();
    expect(find(".pg").classList.contains("open")).toBe(true);

    // Answered: it folds by itself to the done line; opening it again is kept for this ticket's answered questions.
    rows[0] = { ...rows[0]!, answer: { ...answer("答案"), at: "2026-12-12T01:20:00Z" } };
    await vi.advanceTimersByTimeAsync(2500);
    const done = find(".q.latest .pg");
    expect(done.classList.contains("done")).toBe(true);
    expect(done.classList.contains("open")).toBe(false);
    expect(line().textContent).toContain("3 步");
    expect(line().textContent).toContain("用時 30 分");
    expect(line().querySelector(".worker")).toBeNull();
    line().click();
    expect([...root.querySelectorAll(".pg-step")].map(step => step.className.replace("pg-step ", ""))).toEqual(["done", "done", "done"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("progressOpen:project")).toEqual({ "T-01": { run: true, done: [1] } });
    first.dispose();
    second = await mountPanel(rows, () => null, storage, "project", "2026-12-12T01:25:00Z");
    expect(second.find(".q.latest .pg").classList.contains("open")).toBe(true);
  } finally { if (second) second.dispose(); else first.dispose(); }
});

it("keeps each answered question's progress fold apart, drops gone tickets from the stored folds, and patches a live push in place", async () => {
  const kept = new Map<string, unknown>([["progressOpen:project", { "T-01": { done: [2] }, "T-09": { run: false } }]]);
  const storage = { get: vi.fn(async (key: string) => kept.get(key)), set: vi.fn(async (key: string, value: unknown) => { kept.set(key, value); }) };
  const step = (value: string, q: number, minute: number) => ({ step: value, note: "步驟 " + value, at: `2026-12-12T00:${String(minute).padStart(2, "0")}:00Z`, q });
  const rows = [row("T-01", {
    answer: answer("一"), assigned: { worker: "Codex", taskId: "job" },
    questions: [question({ answer: answer("二") }), question({ text: "第三題" })],
    steps: [step("1/2", 1, 1), step("2/2", 1, 2), step("1/2", 2, 4), step("2/2", 2, 5), step("1/3", 3, 7), step("2/3", 3, 9)],
  })];
  const handlers = new Map<string, (data: unknown) => void>();
  const on = (name: string, handler: (data: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name); };
  const { root, dispose } = await mountPanel(rows, () => null, storage, "project", "2026-12-12T00:10:00Z", { on });
  const q = (n: number) => [...root.querySelectorAll<HTMLElement>(".q")].find(node => node.querySelector(".qn")?.textContent === "Q" + n)!;
  try {
    // Q2 (answered, latest) was opened before; Q3 runs, open by default.
    expect(q(2).querySelector(".pg")!.classList.contains("open")).toBe(true);
    expect(q(3).querySelector(".pg")!.classList.contains("open")).toBe(true);
    // Opening Q1's answered progress leaves Q2's as it is; the write drops T-09, which is gone.
    q(1).click();
    q(1).querySelector<HTMLButtonElement>(".pg-line")!.click();
    expect(q(1).querySelector(".pg")!.classList.contains("open")).toBe(true);
    q(2).querySelector<HTMLButtonElement>(".pg-line")!.click();
    expect(q(2).querySelector(".pg")!.classList.contains("open")).toBe(false);
    expect(q(1).querySelector(".pg")!.classList.contains("open")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(kept.get("progressOpen:project")).toEqual({ "T-01": { done: [1] } });

    // A live push fills the open running card's slot in place (no redraw), replaces it, and clears it.
    const card = q(3).querySelector(".pg")!;
    const push = handlers.get("live")!;
    push({ key: "T-01:3", tail: { lines: ["[arm 1/24] BA 75.8"], at: "2026-12-12T00:09:50Z", reading: "run.py", best: "BA 75.8" } });
    expect(q(3).querySelector(".pg")).toBe(card);
    expect(card.querySelector(".pg-live pre")!.textContent).toBe("[arm 1/24] BA 75.8");
    expect(card.querySelector(".pg-kv .c-best .v")!.textContent).toBe("BA 75.8");
    push({ key: "T-01:3", tail: { lines: ["[arm 2/24] BA 76.3"], at: null } });
    expect(card.querySelectorAll(".pg-live")).toHaveLength(1);
    expect(card.querySelector(".c-best")).toBeNull();
    expect(card.querySelector(".pg-live pre")!.textContent).toBe("[arm 2/24] BA 76.3");
    // Pushes for an answered question or of the wrong shape change nothing; a redraw keeps the latest tail.
    push({ key: "T-01:2", tail: { lines: ["x"], at: null } });
    push({ key: "T-01:3", tail: { lines: [1], at: null } });
    push({ key: "../x", tail: null });
    expect(q(2).querySelector(".pg-live")).toBeNull();
    expect(card.querySelector(".pg-live pre")!.textContent).toBe("[arm 2/24] BA 76.3");
    q(3).querySelector<HTMLButtonElement>(".pg-line")!.click();
    q(3).querySelector<HTMLButtonElement>(".pg-line")!.click();
    expect(q(3).querySelector(".pg-live pre")!.textContent).toBe("[arm 2/24] BA 76.3");
    push({ key: "T-01:3", tail: null });
    expect(q(3).querySelector(".pg-live")).toBeNull();
  } finally { dispose(); }
});

it("draws a live log's repeated numbers as charts, moves them in place as readings come, and keeps the raw log a click away", async () => {
  const rows = [row("T-01", { assigned: { worker: "Codex", taskId: "job" }, steps: [{ step: "2/4", note: "評估", at: "2026-12-12T00:05:00Z", q: 1 }] })];
  const handlers = new Map<string, (data: unknown) => void>();
  const on = (name: string, handler: (data: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name); };
  const { root, dispose } = await mountPanel(rows, () => null, undefined, "project", "2026-12-12T00:10:00Z", { on });
  const lines = Array.from({ length: 5 }, (_, i) => `2026-12-12 00:0${i}:00 [page ${i + 1}/20] CER 1${i}.5%`);
  const push = (two: string[]) => handlers.get("live")!({ key: "T-01:1", tail: { lines: two, at: "2026-12-12T00:09:00Z" } });
  try {
    // Two lines a push, as the app reads a log: no chart before MIN_POINTS points, the text tail instead.
    push(lines.slice(0, 2));
    expect(root.querySelector(".pg-chart")).toBeNull();
    expect(root.querySelector(".pg-live pre")!.textContent).toBe(lines.slice(0, 2).join("\n"));
    expect(root.querySelector(".pg-raw")).toBeNull();
    push(lines.slice(1, 3));
    const chart = root.querySelector<HTMLElement>('.pg-chart[data-metric="CER"]')!;
    expect(chart.querySelector(".pg-chart-head .v")!.textContent).toBe("12.5%");
    expect(chart.querySelector(".pg-chart-head .at")!.textContent).toBe("page 3/20");
    expect([...chart.querySelectorAll(".pg-y")].map(node => node.textContent)).toEqual(["12.5%", "10.5%"]);
    expect([...chart.querySelectorAll(".pg-x span")].map(node => node.textContent)).toEqual(["page 1/20", "page 20"]);
    expect([...chart.querySelectorAll(".pg-hits i")].map(node => node.getAttribute("title")))
      .toEqual(["page 1/20 · CER 10.5%", "page 2/20 · CER 11.5%", "page 3/20 · CER 12.5%"]);
    // The next reading moves the same chart: its line, latest value and dot; no date or time became a point or a chart.
    push(lines.slice(2, 4));
    expect(root.querySelector('.pg-chart[data-metric="CER"]')).toBe(chart);
    expect(chart.querySelector(".pg-chart-head .v")!.textContent).toBe("13.5%");
    expect(chart.querySelectorAll(".pg-hits i")).toHaveLength(4);
    expect(chart.dataset.count).toBe("4");
    expect(chart.querySelector(".pg-pt")!.classList.contains("new")).toBe(true);
    expect([...root.querySelectorAll(".pg-chart")].map(node => (node as HTMLElement).dataset.metric)).toEqual(["CER"]);
    // The raw log is one click away and stays so across readings, on the same focused button; folded, a sparkline with
    // the latest value. The head says when the app read the log, not when the log was written.
    const head = root.querySelector(".pg-live-head")!, toggle = root.querySelector<HTMLButtonElement>(".pg-raw")!;
    expect(head.querySelector(".pg-read")!.textContent).toBe("1 分鐘前讀取");
    toggle.focus();
    toggle.click();
    expect(root.querySelector(".pg-live")!.classList.contains("raw")).toBe(true);
    push(lines.slice(3, 5));
    expect(root.querySelector(".pg-live-head")).toBe(head);
    expect(root.querySelector(".pg-raw")).toBe(toggle);
    expect(toggle.ownerDocument.activeElement).toBe(toggle);
    expect(root.querySelector(".pg-live")!.classList.contains("raw")).toBe(true);
    expect(root.querySelector(".pg-raw")!.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector(".pg-live pre")!.textContent).toBe(lines.slice(3, 5).join("\n"));
    root.querySelector<HTMLButtonElement>(".pg-line")!.click();
    expect(root.querySelector(".pg-line .pg-spark b")!.textContent).toBe("14.5%");
    push([...lines.slice(4), "2026-12-12 00:05:00 [page 6/20] CER 9.5%"]);
    expect(root.querySelector(".pg-line .pg-spark b")!.textContent).toBe("9.5%");
    root.querySelector<HTMLButtonElement>(".pg-line")!.click();
    expect(root.querySelector(".pg-chart .pg-chart-head .v")!.textContent).toBe("9.5%");
    expect(root.querySelectorAll(".pg-chart .pg-hits i")).toHaveLength(6);
  } finally { dispose(); }
});

it("reads the shown ticket's --watch source while its questions are on screen, and asks for an unallowed host only on a click", async () => {
  const observers: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) { observers.push(callback); }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  const rows = [row("T-01", {
    assigned: { worker: "Codex", taskId: "job" }, steps: [{ step: "2/4", note: "評估", at: "2026-12-12T00:05:00Z", q: 1 }],
    watch: [{ source: "ssh:howard-32:~/r/eval.log", q: 1, at: "2026-12-12T00:05:00Z" }],
  })];
  const approval = { host: "howard-32", command: "# Botling live source: ssh howard-32 tail -c 65536 (read only)", folder: "/p" };
  let reading: unknown = { source: "ssh:howard-32:~/r/eval.log", status: "approve", progress: null, error: null, readAt: null, approval };
  const requestApproval = vi.fn(async () => ({ allowed: true }));
  const lines = (i: number) => [`[page ${i}/20] CER 1${i}.5%`, `[page ${i + 1}/20] CER 1${i + 1}.5%`];
  const progress = (i: number) => ({ kind: "tail", current: null, total: null, percent: null, detail: "eval_cer.py", lines: lines(i) });
  const { root, call, dispose } = await mountPanel(rows, method => method === "live" ? { "T-01": [reading] } : null,
    undefined, "project", "2026-12-12T00:10:00Z", { requestApproval });
  try {
    // The first look runs at once (before the list is in); the next, 5 s on, names the shown ticket.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toHaveBeenCalledWith("live", expect.objectContaining({ botId: "project", ids: ["T-01"] }));
    // Not allowed yet: a button in the slot, no sheet until it is pressed.
    expect(requestApproval).not.toHaveBeenCalled();
    const allow = root.querySelector<HTMLButtonElement>(".pg-live .pg-allow")!;
    expect(allow.textContent).toBe("允許讀取 howard-32");
    allow.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ botId: "project", command: approval.command, folder: "/p" }));
    // Allowed: each 5 s reading's two lines add to the same chart.
    for (const i of [1, 2, 3]) {
      reading = { source: "ssh:howard-32:~/r/eval.log", status: "ok", progress: progress(i), error: null, readAt: Date.parse("2026-12-12T00:09:00Z"), approval: null };
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(root.querySelector(".pg-allow")).toBeNull();
    expect(root.querySelector(".pg-live-head .reading")!.textContent).toBe("eval_cer.py");
    expect(root.querySelector('.pg-chart[data-metric="CER"] .pg-chart-head .v')!.textContent).toBe("14.5%");
    expect(root.querySelectorAll('.pg-chart[data-metric="CER"] .pg-hits i')).toHaveLength(4);
    // A failed read says why and keeps the last good read's chart and log.
    reading = { source: "ssh:howard-32:~/r/eval.log", status: "error", progress: null, error: "ssh: connect timed out", readAt: null, approval: null };
    await vi.advanceTimersByTimeAsync(5_000);
    const error = root.querySelector<HTMLElement>(".pg-live-head .pg-err")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("讀取失敗：ssh: connect timed out");
    expect(root.querySelector(".pg-live-head .reading")!.textContent).toBe("eval_cer.py");
    expect(root.querySelector('.pg-chart[data-metric="CER"] .pg-chart-head .v')!.textContent).toBe("14.5%");
    expect(root.querySelector(".pg-live pre")!.textContent).toBe(lines(3).join("\n"));
  } finally {
    dispose();
    vi.unstubAllGlobals();
    expect(observers.length).toBeGreaterThan(0);
  }
});

it("draws one live slot per --watch source, named by its run, asks once for a host two sources share, and folds to a sparkline each", async () => {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  const V2 = "ssh:howard-32:~/runs/ocr-v2/eval.log", V3 = "ssh:howard-32:~/runs/ocr-v3/eval.log";
  const at = "2026-12-12T00:05:00Z";
  const rows = [row("T-01", {
    assigned: { worker: "Codex", taskId: "job" }, steps: [{ step: "2/4", note: "兩個 run 平行評估", at, q: 1 }],
    watch: [{ source: V2, q: 1, at }, { source: V3, q: 1, at }],
  })];
  const approval = { host: "howard-32", command: "# Botling live source: ssh howard-32 tail -c 65536 (read only)", folder: "/p" };
  const approve = (source: string): LiveReading => ({ source, status: "approve", progress: null, error: null, readAt: null, approval });
  const ok = (source: string, base: number, i: number): LiveReading => {
    const tail = Array.from({ length: i + 2 }, (_, k) => `[page ${k + 1}/20] CER ${base - k}.5%`);
    return { source, status: "ok", error: null, readAt: Date.parse("2026-12-12T00:09:00Z"), approval: null, tail,
      progress: { kind: "tail", current: null, total: null, percent: null, detail: "eval.py", lines: tail.slice(-2) } };
  };
  let readings: LiveReading[] = [approve(V2), approve(V3)];
  let answer!: (value: { allowed: boolean }) => void;
  const requestApproval = vi.fn(() => new Promise<{ allowed: boolean }>(resolve => { answer = resolve; }));
  const { root, dispose } = await mountPanel(rows, method => method === "live" ? { "T-01": readings } : null,
    undefined, "project", "2026-12-12T00:10:00Z", { requestApproval });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    // A slot per source, in the --watch order, each named by its run; each has the allow button for the host.
    const slots = () => [...root.querySelectorAll<HTMLElement>(".pg-now > .pg-live")];
    expect(slots().map(slot => slot.querySelector(".pg-live-head .src")!.textContent)).toEqual(["ocr-v2/eval.log", "ocr-v3/eval.log"]);
    expect(slots().map(slot => slot.querySelector<HTMLElement>(".pg-live-head .src")!.title)).toEqual([V2, V3]);
    const buttons = root.querySelectorAll<HTMLButtonElement>(".pg-live .pg-allow");
    expect(buttons).toHaveLength(2);
    // Pressing both asks the app's sheet once for the host; nor does a reading that still says "approve" after the
    // user allowed it show the button again.
    buttons[0]!.click();
    buttons[1]!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(requestApproval).toHaveBeenCalledTimes(1);
    answer({ allowed: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(root.querySelector(".pg-allow")).toBeNull();
    root.querySelectorAll<HTMLButtonElement>(".pg-allow").forEach(button => button.click());
    expect(requestApproval).toHaveBeenCalledTimes(1);
    // Read: each source's own chart, kept apart.
    for (const i of [1, 2, 3]) {
      readings = [ok(V2, 20, i), ok(V3, 30, i)];
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(slots()).toHaveLength(2);
    expect(slots().map(slot => slot.querySelector('.pg-chart[data-metric="CER"] .pg-chart-head .v')!.textContent)).toEqual(["16.5%", "26.5%"]);
    // Folded: one sparkline per source, each named by its run.
    root.querySelector<HTMLButtonElement>(".pg-line")!.click();
    const sparks = [...root.querySelectorAll<HTMLElement>(".pg-line .pg-spark")];
    expect(sparks.map(spark => [spark.querySelector(".src")!.textContent, spark.querySelector("b")!.textContent])).toEqual([["ocr-v2", "16.5%"], ["ocr-v3", "26.5%"]]);
    expect(sparks.map(spark => spark.title.split(" · ")[0])).toEqual(["ocr-v2/eval.log", "ocr-v3/eval.log"]);
    readings = [ok(V2, 20, 4), ok(V3, 30, 4)];
    await vi.advanceTimersByTimeAsync(5_000);
    expect([...root.querySelectorAll(".pg-line .pg-spark b")].map(node => node.textContent)).toEqual(["15.5%", "25.5%"]);
    // One source cleared (`--watch off --watch V3`): its slot goes on the next draw.
    root.querySelector<HTMLButtonElement>(".pg-line")!.click();
    rows[0] = { ...rows[0]!, watch: [{ source: V3, q: 1, at }] };
    readings = [ok(V3, 30, 5)];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(slots().map(slot => slot.querySelector(".pg-live-head .src")!.textContent)).toEqual(["eval.log"]);
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

it("shows the allow button again after the user refuses, and after an allowed host asks again once it was read", async () => {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  const SOURCE = "ssh:howard-32:~/r/eval.log", at = "2026-12-12T00:05:00Z";
  const rows = [row("T-01", { assigned: { worker: "Codex", taskId: "job" }, steps: [{ step: "2/4", note: "評估", at, q: 1 }], watch: [{ source: SOURCE, q: 1, at }] })];
  const approval = { host: "howard-32", command: "# Botling live source: ssh howard-32 tail -c 65536 (read only)", folder: "/p" };
  const approve: LiveReading = { source: SOURCE, status: "approve", progress: null, error: null, readAt: null, approval };
  const ok: LiveReading = { source: SOURCE, status: "ok", error: null, readAt: Date.parse("2026-12-12T00:09:00Z"), approval: null, tail: ["[page 1/20] CER 9.5%"],
    progress: { kind: "tail", current: null, total: null, percent: null, detail: "eval.py", lines: ["[page 1/20] CER 9.5%"] } };
  let reading = approve, allowed = false;
  const requestApproval = vi.fn(async () => ({ allowed }));
  const { root, dispose } = await mountPanel(rows, method => method === "live" ? { "T-01": [reading] } : null,
    undefined, "project", "2026-12-12T00:10:00Z", { requestApproval });
  const button = () => root.querySelector<HTMLButtonElement>(".pg-live .pg-allow");
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    // Refused: the next reading (still "approve") shows the button again, and a press asks again.
    button()!.click();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(button()).not.toBeNull();
    expect(root.querySelector(".pg-live-head .reading")!.textContent).not.toBe("已允許，讀取中…");
    // Allowed, then read: a later "approve" (the user took it back) shows the button again.
    allowed = true;
    button()!.click();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requestApproval).toHaveBeenCalledTimes(2);
    expect(button()).toBeNull();
    reading = ok;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(button()).toBeNull();
    reading = approve;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(button()!.textContent).toBe("允許讀取 howard-32");
  } finally {
    dispose();
    vi.unstubAllGlobals();
  }
});

it("draws the worker's own card in place of the live area, feeds it every reading's tail, keeps it across draws and themes, and falls back on a failure", async () => {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
  const card = { path: ".bot/tickets/T-01/progress.html", q: 1, at: "2026-12-12T00:06:00Z" };
  let rows = [row("T-01", {
    assigned: { worker: "Codex", taskId: "job" }, steps: [{ step: "2/4", note: "評估", at: "2026-12-12T00:05:00Z", q: 1 }],
    watch: [{ source: "/r/eval.log", q: 1, at: "2026-12-12T00:05:00Z" }], card,
  })];
  // The app reads the log's last 64 KB: the tail has every page so far, the parsed progress only the last two lines.
  const tail = (n: number) => Array.from({ length: n }, (_, i) => `[page ${i + 1}/20] CER 1${i}.5%`);
  let reading: LiveReading = { source: "/r/eval.log", status: "ok", error: null, readAt: Date.parse("2026-12-12T00:09:00Z"), approval: null,
    progress: { kind: "steps", current: 4, total: 20, percent: 20, detail: "eval_cer.py", lines: tail(4).slice(-2) }, tail: tail(4) };
  const html = vi.fn(() => ({ path: card.path, at: card.at, html: "<p id=own>card</p>" }));
  const { root, call, dispose } = await mountPanel(rows, (method, params) => method === "live" ? { "T-01": [reading] }
    : method === "card" && params.id === "T-01" ? html() : method === "list" ? [...rows] : null,
    undefined, "project", "2026-12-12T00:10:00Z");
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(call).toHaveBeenCalledWith("card", expect.objectContaining({ botId: "project", id: "T-01" }));
    const frame = root.querySelector<HTMLIFrameElement>(".pg-now.custom [data-live-card='T-01'] iframe.pg-card")!;
    expect(frame.srcdoc).toContain("<p id=own>card</p>");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(root.querySelector(".pg-live")).toBeNull();
    // The frame's window now (a frame moved without moveBefore, as in jsdom, gets a new one and says ready again).
    const posts = () => vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
    const last = () => posts().mock.calls.at(-1)![0];
    const send = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data, origin: "null", source: frame.contentWindow }));
    posts();
    send({ type: "botling.card-ready" });
    expect(last()).toMatchObject({ type: "botling.live", lines: tail(4), progress: { current: 4 } });
    // Every reading is pushed to the same frame; a redraw (a new step) moves it into the new card, not a new frame.
    reading = { ...reading, tail: tail(6), progress: { ...reading.progress!, current: 6, lines: tail(6).slice(-2) } };
    rows = [{ ...rows[0]!, steps: [...rows[0]!.steps, { step: "3/4", note: "再評估", at: "2026-12-12T00:09:30Z", q: 1 }] }];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(root.textContent).toContain("再評估");
    expect(root.querySelector(".pg-now.custom iframe")).toBe(frame);
    expect(html).toHaveBeenCalledTimes(1);
    posts();
    send({ type: "botling.card-ready" });
    expect(last()).toMatchObject({ lines: tail(6) });
    // The app's theme changes: the card gets its last data again with the new theme.
    document.documentElement.setAttribute("data-theme", "light");
    await vi.advanceTimersByTimeAsync(0);
    expect(last()).toMatchObject({ lines: tail(6), theme: { mode: "light" } });
    // The card fails: the default live area comes back, drawn from the whole tail rather than its last two lines.
    send({ type: "botling.card-error", message: "boom" });
    expect(root.querySelector(".pg-now.custom")).toBeNull();
    expect(frame.isConnected).toBe(false);
    expect(root.querySelectorAll('.pg-chart[data-metric="CER"] .pg-hits i')).toHaveLength(6);
  } finally {
    dispose();
    document.documentElement.removeAttribute("data-theme");
    vi.unstubAllGlobals();
  }
});
