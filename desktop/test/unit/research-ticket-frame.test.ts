// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import type { Reply, Review, Submission, Ticket } from "../../builtin-plugins/botling.tickets/src/store";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { chromeIconPaths } from "../../src/contract/chrome-icon-paths";
import { engineIcon } from "../../plugin-sdk/icons";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import { declarations, parseCssRules } from "../helpers/css-rules";
import { reportDocument, reportFrame } from "../../builtin-plugins/botling.tickets/src/report-frame";
import { sectionTitles } from "../../builtin-plugins/botling.tickets/src/reply";
import { desktop } from "../helpers";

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
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.srcdoc).toBe(reportDocument(input));
  const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content")?.split("; ");
  expect(csp).toEqual(expect.arrayContaining(["default-src 'none'", "frame-src 'none'", "form-action 'none'", "img-src data:"]));
  expect(doc.querySelector("script, base, link, iframe, [onclick], [srcset], [target]")).toBeNull();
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
  let rows = [{
    id: "T-01", text: "Question", type: "不懂的問題", topic: "待歸類", state: "規劃中", steps: [] as object[],
    updatedAt: "2026-12-12T06:32:00Z", assigned: { worker: "Worker", taskId: "w-5" }, parentId: null, reportPath: ".bot/tickets/T-01/report.html", delivery: "sent",
  }];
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
    expect(button("送出工單").querySelector("path")?.getAttribute("d")).toBe(chromeIconPaths.arrowUp);
    expect(root.querySelector(".worker-capacity")?.textContent).toBe("4/41");
    expect([...root.querySelectorAll(".worker-capacity path")].map(path => path.getAttribute("d")))
      .toEqual([chromeIconPaths.workers, chromeIconPaths.queue]);
    expect(root.querySelector(".worker-capacity")?.getAttribute("aria-label")).toBe("Worker 執行中 4，上限 4，排隊中 1");
    expect(root.querySelector(".ticket-row")?.textContent).toContain("排隊中");
    root.querySelector<HTMLButtonElement>(".ticket-row")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector(".note-by .state")?.textContent).toContain("排隊中");
    const frame = root.querySelector("iframe")!;
    expect(frame.srcdoc).toContain("First report");
    const removed: Node[] = [];
    const watch = new MutationObserver(records => { for (const record of records) removed.push(...record.removedNodes); });
    watch.observe(root, { childList: true, subtree: true });
    try {
      capacity = { ...capacity, queuedTaskIds: [] };
      rows = [{ ...rows[0]!, steps: [{ step: "1/3", note: "Worker progress" }] }];
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.textContent).toContain("Worker progress");
      expect(root.querySelector(".worker-capacity")?.textContent).toBe("4/40");
      expect(root.querySelector(".note-by .state")?.textContent).not.toContain("排隊中");
      expect(root.querySelector("iframe")).toBe(frame);
      expect(removed.some(node => node === frame || node.contains(frame))).toBe(false);

      expect(root.querySelector(".steps")?.textContent).toContain("步驟 1/3");
      expect(root.querySelector(".steps")?.textContent).toContain("Worker");
      expect(root.querySelector(".note-by time")?.getAttribute("datetime")).toBe(rows[0].updatedAt);
      expect(root.textContent).not.toContain("w-5");
      button("查看進度與分派資訊").click();
      const details = root.querySelector("details")!;
      expect(details.open).toBe(false);
      expect(details.textContent).toContain("w-5");
      details.open = true;
      rows = [{ ...rows[0], steps: [...rows[0].steps, { step: "3/3", note: "Final comparison" }] }];
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.querySelector("details")?.open).toBe(true);
      expect(root.querySelector("#pop")?.textContent).toContain("Final comparison");
      button("展開閱讀報告").click();
      expect(root.querySelector("nav")?.hidden).toBe(true);
      expect(root.querySelector<HTMLElement>("#composer-slot")?.hidden).toBe(true);
      expect(frame.getAttribute("sandbox")).toBe("");
      button("回到工單").click();
      expect(root.querySelector("nav")?.hidden).toBe(false);
      expect(root.querySelector(".meta")?.textContent).toBe("工單T-01類型不懂的問題主題待歸類");
      expect(root.querySelector(".meta .topic path")?.getAttribute("d")).toBe(chromeIconPaths.pencil);
      button("變更主題").click();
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
      expect(root.querySelector(".pinned")?.textContent).toContain("資料");
      expect(root.querySelector("iframe")).toBe(frame);
      expect(removed.some(node => node === frame || node.contains(frame))).toBe(false);

      html = "<h1>Updated report</h1>";
      await vi.advanceTimersByTimeAsync(2500);
      expect(root.querySelector("iframe")).not.toBe(frame);
      expect(root.querySelector("iframe")?.srcdoc).toContain("Updated report");
    } finally { watch.disconnect(); }
  } finally { dispose(); }
});

it("asks the worker for a free-form offline page, with no fixed template and no other plugin's report rules", () => {
  const folder = join(desktop, "builtin-plugins", "botling.tickets", "skills", "research-tickets");
  expect(readdirSync(folder)).toEqual(["SKILL.md"]);
  const skill = readFileSync(join(folder, "SKILL.md"), "utf8");
  expect(skill).toMatch(/Design it freely in your own style/);
  // Only what the ticket tab needs: the size the store reads, the sandbox's offline rule, the section ids it marks.
  expect(skill).toContain("128 KiB");
  expect(skill).toMatch(/no `<script>`/);
  expect(skill).toMatch(/stable `id`/);
  expect(skill).not.toMatch(/template|botling\.report|build-report|<details>|caption/i);
});

function row(id: string, values: Partial<Ticket> = {}): Ticket {
  return {
    id, requestId: crypto.randomUUID(), text: "Question " + id, topic: "constructor", type: "不懂的問題",
    state: "規劃中", assigned: null, delivery: "sent", steps: [], reportPath: null, judgement: false, parentId: null,
    createdAt: "2026-12-12T00:01:00Z", updatedAt: "2026-12-12T00:02:00Z", ...values,
  };
}

type Params = { id?: string; submission?: Submission; reply?: Reply; requestId?: string };

type Storage = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };

/** The values one storage key was given, in order (the fold and the last place share the plugin's storage). */
const sets = (set: { mock: { calls: unknown[][] } }, key: string) => set.mock.calls.filter(([name]) => name === key).map(([, value]) => value);

async function mountPanel(rows: Ticket[], respond: (method: string, params: Params) => unknown = () => null, storage?: Storage, botId = "project") {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const bundle = join(desktop, "out", "builtin-plugins", "botling.tickets", "dist", "web.js");
  const { activate } = await import(/* @vite-ignore */ bundle);
  const root = document.createElement("div");
  document.body.append(root);
  const call = vi.fn(async (method: string, params: Params) => respond(method, params) ?? (method === "list" ? [...rows] : null));
  let dispose = () => {};
  activate({
    context: { botId }, host: { call }, ...(storage ? { storage } : {}),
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
    anchor("變更主題").click();
    expect(pop().getAttribute("role")).toBe("dialog");
    expect(anchor("變更主題").getAttribute("aria-haspopup")).toBe("dialog");
    expect(focused().getAttribute("aria-label")).toBe("工單主題");
    key("Home");
    expect(focused().getAttribute("aria-label")).toBe("工單主題");
    key("ArrowDown");
    expect(focused().getAttribute("aria-label")).toBe("儲存主題");
    key("Tab", { shiftKey: true });
    key("Tab", { shiftKey: true });
    expect(focused().closest("#pop")).not.toBeNull();
    expect(focused().textContent).toContain("gamma");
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
    first.click("收合問題樹");
    await vi.advanceTimersByTimeAsync(0);
    expect(first.find("nav").hidden).toBe(true);
    expect(sets(storage.set, "railCollapsed")).toEqual([true]);
    first.find(".last-reply").click();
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
    second.click("展開問題樹");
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
    third.click("收合問題樹");
    third.click("展開問題樹");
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
    fourth.click("收合問題樹");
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
    click("收合問題樹");
    await vi.advanceTimersByTimeAsync(0);
    expect(find("nav").hidden).toBe(true);
    await resize(390);
    click("返回工單列表");
    expect(find("nav").hidden).toBe(false);
    click("切換檢視 · 問題樹");
    item("未解聚焦");
    click("切換檢視 · 未解聚焦");
    item("問題樹");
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
    first.click("顯示已解工單");
    first.item("T-02", ".ticket-row");
    await vi.advanceTimersByTimeAsync(0);
    scrollTo(first.find(".user-bubble"), 30);
    first.click("展開閱讀報告");
    await vi.advanceTimersByTimeAsync(0);
    // Scrolling writes once it settles, not on every scroll event.
    const before = sets(storage.set, "lastTicket:project").length;
    for (const top of [40, 80, 120]) scrollTo(first.find("#messages"), top);
    await vi.advanceTimersByTimeAsync(300);
    expect(sets(storage.set, "lastTicket:project").slice(before)).toEqual([{ id: "T-02", focus: false, reading: true, top: 120, quote: 30 }]);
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
    // The question is hidden while reading, so its offset is written again when reading mode ends.
    expect(second.find(".user-bubble").scrollTop).toBe(0);
    second.click("回到工單");
    expect(second.find(".list").textContent).toContain("T-02");
    expect(second.find(".user-bubble").scrollTop).toBe(30);
    await vi.advanceTimersByTimeAsync(300);
    expect(storage.set).toHaveBeenLastCalledWith("lastTicket:project", { id: "T-02", focus: false, reading: false, top: 120, quote: 30 });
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
    first.click("切換檢視 · 問題樹");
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
    ["fold", panel => press(panel, "收合問題樹")],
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
      expect(root.querySelector(".steps .engine-mark")).toBeNull();
      expect(find(".steps .worker").textContent).toBe(ticket.assigned?.worker);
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

it("retains unresolved descendants, filter and folds, links all direct replies, and matches only actual queue IDs", async () => {
  const rows = [
    row("T-01", { state: "待審視", assigned: { worker: "Codex", taskId: "real" } }),
    row("T-02", { parentId: "T-01", state: "已解", judgement: true }),
    row("T-03", { parentId: "T-02", assigned: { worker: "Codex helper", taskId: "job" } }),
    row("T-04", { topic: "__proto__", state: "執行中" }),
  ];
  const { root, find, click, item, dispose } = await mountPanel(rows, method =>
    method === "workerCapacity" ? { limit: null, running: 7, queuedTaskIds: ["job", "other"] } : null);
  try {
    expect(find(".steps .worker").textContent).toBe("Codex");
    expect(find(".tools").textContent).toContain("回覆");
    expect(find(".tools").textContent).not.toContain("審視回覆");
    expect(find(".children").textContent).toContain("T-03");
    expect(find(".list").textContent).not.toContain("T-02");
    click("收合T-01 的接續工單");
    rows[3] = { ...rows[3], text: "Another topic" };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".list").textContent).not.toContain("T-03");
    click("展開T-01 的接續工單");
    click("依主題篩選");
    item("constructor");
    expect(find(".list").textContent).not.toContain("T-04");
    click("清除主題篩選");
    click("查看所有審視回覆與子工單");
    expect(find("#pop").textContent).toContain("審視回覆已解");
    expect(find("#pop").textContent).not.toContain("T-03");
    item("T-02");
    expect(find(".meta").textContent).toContain("T-02");
    // A judgement child written before in-place replies still opens and says what it is.
    expect(find(".no-report").textContent).toContain("這是你對 T-01 的審視回覆");
    expect(root.querySelector(".strip")).toBeNull();
    find(".parent").click();
    expect(find(".meta .id").textContent).toBe("T-01");
    click("隱藏已解工單");
    click("Worker 執行中 7，上限 ∞，排隊中 2");
    expect(find("#pop").textContent).toContain("T-03");
    expect(find("#pop").textContent).not.toContain("T-01");
    item("T-03");
    expect(find(".steps").textContent).toContain("Codex helper");
    expect(root.querySelector(".steps [data-engine]")).toBeNull();
    expect(find(".tools").textContent).toContain("子工單");
    click("切換檢視 · 問題樹");
    item("未解聚焦");
    expect([...root.querySelectorAll(".lane h2")].map(title => title.textContent)).toEqual(["待我審視1", "規劃中1", "執行中1"]);
    click("顯示已解工單");
    item("T-02", ".lane.solved button");
    expect(find('[aria-label="返回工單列表"] path').getAttribute("d")).toBe(chromeIconPaths.chevronLeft);
    click("返回工單列表");
    expect(find(".lanes").hidden).toBe(false);
  } finally { dispose(); }
});

it("keeps drafts per target, respects IME and Shift, and deduplicates button and Enter retries", async () => {
  const rows = [row("T-01", { state: "待審視" })];
  const sends: Reply[] = [];
  const { root, input, type, enter, click, item, find, dispose } = await mountPanel(rows, (method, { reply }) => {
    if (method === "submit") throw new Error("a reply must not create a ticket");
    if (method !== "reply") return null;
    sends.push(reply!);
    if (sends.length === 1) throw new Error("送出失敗");
    rows[0] = { ...rows[0]!, reviews: [review({ requestId: reply!.requestId, text: reply!.text, delivery: "sending" })] };
    return rows[0];
  });
  try {
    expect(input.maxLength).toBe(4000);
    type("可以\n照這版");
    click("工單類型 · 不懂的問題");
    item("想測的想法");
    click("開新工單");
    expect(input.value).toBe("");
    type("Root draft");
    item("T-01", ".ticket-row");
    expect(input.value).toBe("可以\n照這版");
    expect(enter({ isComposing: true })).toBe(true);
    expect(enter({ keyCode: 229 })).toBe(true);
    expect(enter({ shiftKey: true })).toBe(true);
    expect(sends).toHaveLength(0);
    click("送出工單");
    enter();
    expect(input.readOnly).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(find("#notice").textContent).toBe("送出失敗");
    expect(sends).toHaveLength(1);
    click("開新工單");
    expect(input.value).toBe("Root draft");
    item("T-01", ".ticket-row");
    enter();
    enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
    expect(sends[1]).toEqual({ requestId: expect.any(String), parentId: "T-01", text: "可以\n照這版" });
    expect(input.value).toBe("");
    expect(input.readOnly).toBe(false);
    expect(find(".meta .id").textContent).toBe("T-01");
    expect(root.querySelector(".last-reply")).toBeNull();
    expect(find(".strip").textContent).toContain("照這版");
    click("接續方式 · 回覆");
    item("子工單");
    expect(find(".tools").textContent).toContain("子工單");
  } finally { dispose(); }
});

function review(values: Partial<Review> = {}): Review {
  return {
    requestId: crypto.randomUUID(), text: "那現在 μ 的估計還差哪裡了", at: "2026-12-12T00:03:00Z", delivery: "sent", stage: "sent",
    from: "待審視", to: null, answer: null, added: [], changed: [], updatedAt: "2026-12-12T00:03:00Z", ...values,
  };
}

it("answers a reply on the same ticket: the strip walks its stages, then shows the answer, the state change and the marked sections", async () => {
  const report = '<h1>μ 估計仍偏高</h1><section id="s1"><h2>偏差從哪來</h2><p>暖機</p></section>'
    + '<section id="s2"><h2>等你決定</h2><p>重跑？</p></section>';
  const rows = [row("T-01", { state: "待審視", reportPath: ".bot/tickets/T-01/report.html",
    steps: [{ step: "2/2", note: "建議先排除暖機樣本", at: "2026-12-12T00:02:00Z" }] })];
  const { root, call, find, click, type, enter, dispose } = await mountPanel(rows, (method, { reply }) => {
    if (method === "report") return report;
    if (method !== "reply") return null;
    rows[0] = { ...rows[0]!, reviews: [review({ requestId: reply!.requestId, text: reply!.text, delivery: "sending" })] };
    return rows[0];
  });
  try {
    expect(find(".tools").textContent).toContain("回覆");
    expect(root.querySelector("textarea")!.placeholder).toContain("問題或判斷");
    const frame = root.querySelector("iframe")!;
    type("那現在 μ 的估計還差哪裡了");
    enter();
    enter();
    await vi.advanceTimersByTimeAsync(0);
    // Frame 2: no jump, no new ticket; a 「你的回覆」 strip above the report at 已送出.
    expect(call.mock.calls.filter(([method]) => method === "reply")).toHaveLength(1);
    expect(call.mock.calls.some(([method]) => method === "submit")).toBe(false);
    expect(find(".meta .id").textContent).toBe("T-01");
    expect(find(".bot-column").firstElementChild?.nextElementSibling).toBe(find(".reply"));
    expect(find(".strip.live .you").textContent).toContain("你那現在 μ 的估計還差哪裡了");
    expect(find(".flowline .on").textContent).toBe("已送出");
    expect(find(".flowline").textContent).toContain("等待主 bot 接收");
    expect(find(".steps").textContent).toContain("等待主 bot 處理你的回覆");
    expect(root.querySelector("iframe")).toBe(frame);
    expect(frame.srcdoc).not.toContain("data-ticket-marks");

    rows[0] = { ...rows[0]!, reviews: [{ ...rows[0]!.reviews![0]!, delivery: "sent", stage: "received" }] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".flowline .on").textContent).toBe("主 bot 收到");
    expect(find(".flowline").textContent).not.toContain("等待主 bot 接收");
    expect(find(".flowline .dot.done").nextElementSibling?.textContent).toBe("已送出");

    // Frame 3: the coordinator works on it; state and steps update on T-01 itself, 「報告更新中」 shows, the report is not dimmed.
    rows[0] = { ...rows[0]!, state: "執行中", steps: [...rows[0]!.steps, { step: "1/2", note: "拆解偏差來源", at: "2026-12-12T00:04:00Z" }],
      reviews: [{ ...rows[0]!.reviews![0]!, stage: "working" }] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".flowline .on").textContent).toBe("回答／套用中");
    expect(find(".steps").textContent).toContain("拆解偏差來源");
    expect(find(".upd").textContent).toContain("報告更新中");
    expect(find(".frame").classList.contains("dim")).toBe(false);

    // Frame 4: the answer on the strip, the state change and the changed sections, marked in the report.
    rows[0] = { ...rows[0]!, state: "待審視", reviews: [{ ...rows[0]!.reviews![0]!, stage: "done", from: "執行中", to: "待審視",
      answer: "差在兩處：暖機前 200 步把均值拉高約 6 點。", added: ["s1"], changed: ["s2"] }] };
    await vi.advanceTimersByTimeAsync(2500);
    expect(root.querySelector(".strip.live")).toBeNull();
    expect(root.querySelector(".upd")).toBeNull();
    expect(find(".frame").classList.contains("dim")).toBe(false);
    expect(find(".strip.done .ans").textContent).toContain("答差在兩處：暖機前 200 步把均值拉高約 6 點。");
    expect(find('.chip[data-section="s1"]').textContent).toBe("新段落 · 偏差從哪來");
    expect(find('.chip[data-section="s2"]').textContent).toBe("已更新 · 等你決定");
    expect(find(".chip.state-change").textContent).toBe("執行中待審視");
    const marked = root.querySelector("iframe")!;
    expect(marked).not.toBe(frame);
    const doc = new DOMParser().parseFromString(marked.srcdoc, "text/html");
    expect(doc.querySelector("style[data-ticket-marks]")?.textContent).toContain('[id="s1"]');
    expect(doc.querySelector("style[data-ticket-marks]")?.textContent).toContain("新段落");
    expect(doc.getElementById("s1")?.textContent).toContain("暖機");
    expect(marked.getAttribute("sandbox")).toBe("");
    await vi.advanceTimersByTimeAsync(2500);
    expect(root.querySelector("iframe")).toBe(marked);

    click("審視紀錄 · 1 則回覆");
    expect(find("#pop").textContent).toContain("審視紀錄 · T-01");
    expect(find("#pop .review-entry").textContent).toContain("那現在 μ 的估計還差哪裡了");
    expect(find("#pop .review-entry").textContent).toContain("答 差在兩處");
    click("審視紀錄 · 1 則回覆");
    click("收合回答");
    expect(root.querySelector(".strip .ans")).toBeNull();
    expect(find(".strip .you").textContent).toContain("那現在");
    click("展開回答");
    expect(find(".strip .ans")).not.toBeNull();
    click("展開閱讀報告");
    expect(find(".reply").hidden).toBe(true);
    click("回到工單");
    expect(find(".reply").hidden).toBe(false);
  } finally { dispose(); }
});

it("stays on the parent after opening a child ticket, and retries an unsent reply once", async () => {
  const rows = [row("T-01", { state: "執行中", reviews: [review({ delivery: "failed" })] })];
  const { root, call, find, click, item, type, enter, dispose } = await mountPanel(rows, (method, params) => {
    if (method === "submit") {
      const child = row("T-02", { ...params.submission!, delivery: "sending" });
      rows.push(child);
      return child;
    }
    if (method === "retry") {
      rows[0] = { ...rows[0]!, reviews: [{ ...rows[0]!.reviews![0]!, delivery: "uncertain" }] };
      return rows[0];
    }
    return null;
  });
  try {
    expect(find(".flowline").textContent).toContain("主 bot 尚未收到回覆");
    click("重新傳送回覆");
    click("重新傳送回覆");
    await vi.advanceTimersByTimeAsync(0);
    expect(call.mock.calls.filter(([method]) => method === "retry")).toEqual([
      ["retry", { botId: "project", id: "T-01", requestId: rows[0]!.reviews![0]!.requestId }],
    ]);
    expect(find(".flowline").textContent).toContain("傳送結果未確認");
    expect(root.querySelector('[aria-label="重新傳送回覆"]')).toBeNull();

    expect(find(".tools").textContent).toContain("子工單");
    type("另開一張比較 EA");
    enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(call.mock.calls.filter(([method]) => method === "submit")).toHaveLength(1);
    expect(find(".meta .id").textContent).toBe("T-01");
    expect(find("#notice").textContent).toBe("T-02 已儲存，等待主 bot 接收");
    expect(find(".last-reply").textContent).toContain("T-02");
    expect(find(".children").textContent).toContain("T-02");
    item("T-02", ".ticket-row");
    expect(find(".meta .id").textContent).toBe("T-02");
  } finally { dispose(); }
});

it("marks only well-formed section ids in the report frame", () => {
  const html = '<section id="s1"><h2>A</h2></section>';
  const doc = new DOMParser().parseFromString(reportDocument(html, { added: ["s1"], changed: ['x"]{}body{display:none}', "s2"] }), "text/html");
  const style = doc.querySelector("style[data-ticket-marks]")!.textContent!;
  expect(style).toContain('[id="s1"]');
  expect(style).toContain('[id="s2"]');
  expect(style).not.toContain("display:none");
  expect(reportDocument(html, { added: [], changed: [] })).toBe(reportDocument(html));
});

/** The elements the frame's 「＋ 新段落」/「已更新」 tags land on: the mark style's `::after` selectors, run in the document. */
function taggedHeadings(html: string, marks: { added: string[]; changed: string[] }) {
  const doc = new DOMParser().parseFromString(reportDocument(html, marks), "text/html");
  const style = doc.querySelector("style[data-ticket-marks]")!.textContent!;
  const selectors = style.split("}").filter(rule => rule.includes("::after")).map(rule => rule.slice(0, rule.indexOf("{")).replace(/::after/g, ""));
  return selectors.map(selector => [...doc.querySelectorAll(selector)].map(node => node.closest("[id]")!.id + ":" + node.localName));
}

it("tags one heading per marked section, the same one the answer's chips are titled by", () => {
  // Sections that hold an h2 and a nested <details><summary>: only the h2 is tagged and names the chip.
  const template = ["s1", "s2", "s3"].map(id => `<section id="${id}"><h2>Title ${id}</h2><p>Claim</p>`
    + `<details><summary>Evidence ${id}</summary><code>run.log</code></details></section>`).join("");
  expect(taggedHeadings(template, { added: ["s1"], changed: ["s2", "s3"] })).toEqual([["s1:h2"], ["s2:h2", "s3:h2"]]);
  const doc = new DOMParser().parseFromString(template, "text/html");
  const titles = sectionTitles(template);
  for (const id of ["s1", "s2", "s3"]) expect(titles.get(id)).toBe(doc.querySelector("#" + id + " > h2")!.textContent!.trim());
  // First direct-child heading, whatever its tag; a nested one is never the title.
  const html = '<section id="a"><div><h2>nested</h2></div><details><summary>evidence</summary></details><h3>A title</h3><h2>later</h2></section>'
    + '<details id="d"><summary>D title</summary><h2>inside</h2></details>';
  expect(taggedHeadings(html, { added: ["a"], changed: ["d"] })).toEqual([["a:h3"], ["d:summary"]]);
  expect([...sectionTitles(html)]).toEqual([["a", "A title"], ["d", "D title"]]);
});

it("never dims the report and ends 「報告更新中」 when the reply is done, the ticket leaves 執行中 or a newer reply comes", async () => {
  const working = review({ stage: "working", delivery: "sent" });
  const rows = [row("T-01", { state: "執行中", reportPath: ".bot/tickets/T-01/report.html", reviews: [working] })];
  const { root, find, dispose } = await mountPanel(rows, method => method === "report" ? '<section id="s1"><h2>A</h2></section>' : null);
  const poll = async (values: Partial<Ticket>) => { rows[0] = { ...rows[0]!, ...values }; await vi.advanceTimersByTimeAsync(2500); };
  const updating = () => !!root.querySelector(".upd");
  try {
    expect(updating()).toBe(true);
    // A coordinator turn that failed after setting 待審視 leaves the reply at 回答／套用中, never a dim report.
    await poll({ state: "待審視" });
    expect(updating()).toBe(false);
    expect(find(".flowline .on").textContent).toBe("回答／套用中");
    expect(find(".frame").classList.contains("dim")).toBe(false);
    await poll({ state: "執行中" });
    expect(updating()).toBe(true);
    await poll({ state: "已解" });
    expect(updating()).toBe(false);
    await poll({ state: "執行中", reviews: [working, review({ stage: "sent" })] });
    expect(updating()).toBe(false);
    await poll({ reviews: [working] });
    expect(updating()).toBe(true);
    await poll({ reviews: [{ ...working, stage: "done", answer: "好了", to: "執行中" }] });
    expect(updating()).toBe(false);
    expect(root.querySelector(".frame.dim, iframe[style]")).toBeNull();
    const rules = parseCssRules(root.querySelector("style")!.textContent!);
    expect(rules.some(rule => rule.selectors.some(selector => selector.includes(".dim")))).toBe(false);
    // The section chips are labels, not links: no link colour.
    expect(declarations(rules, ".chip").get("color")).not.toContain("--link");
  } finally { dispose(); }
});

it("titles an answer's chips from the open ticket's own report only", async () => {
  const rows = [
    row("T-01", { reportPath: ".bot/tickets/T-01/report.html" }),
    row("T-02", { reviews: [review({ stage: "done", answer: "見報告", added: ["s1"], changed: [] })] }),
  ];
  const { root, item, dispose } = await mountPanel(rows, (method, { id }) => method === "report" && id === "T-01"
    ? '<section id="s1"><h2>T-01 的段落</h2></section>' : null);
  try {
    expect(root.querySelector("iframe")?.srcdoc).toContain("T-01 的段落");
    item("T-02", ".ticket-row");
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector<HTMLElement>('.chip[data-section="s1"]')!.textContent).toBe("新段落 · s1");
  } finally { dispose(); }
});

it("marks the report by the ticket as it is after the report read, not as it was before", async () => {
  const report = '<section id="s1"><h2>A</h2></section>';
  const done = review({ stage: "done", answer: "加了 s1", added: ["s1"] });
  const rows = [row("T-01", { state: "待審視", reportPath: ".bot/tickets/T-01/report.html", reviews: [done] })];
  const reads: ((html: string) => void)[] = [];
  const { root, call, type, enter, dispose } = await mountPanel(rows, (method, { reply }) => {
    if (method === "report") return new Promise<string>(resolve => reads.push(resolve));
    if (method !== "reply") return null;
    rows[0] = { ...rows[0]!, reviews: [done, review({ requestId: reply!.requestId, text: reply!.text })] };
    return rows[0];
  });
  try {
    expect(reads).toHaveLength(1);
    // While the first report read is out, a new reply lands on T-01: its latest reply is no longer an answer.
    type("再看一次");
    enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(call.mock.calls.filter(([method]) => method === "reply")).toHaveLength(1);
    reads[0]!(report);
    await vi.advanceTimersByTimeAsync(0);
    const frame = root.querySelector("iframe")!;
    expect(frame.srcdoc).toContain("<h2>A</h2>");
    expect(frame.srcdoc).not.toContain("data-ticket-marks");
  } finally { dispose(); }
});

it("handles the narrow list, failed delivery, uncertain result, and report recovery", async () => {
  vi.stubGlobal("innerWidth", 390);
  const rows = [row("T-01", { delivery: "failed" })];
  let missing = false;
  const { root, call, item, click, find, dispose } = await mountPanel(rows, method => {
    if (method === "retry") return rows[0] = { ...rows[0], delivery: "uncertain" };
    if (method === "report") {
      if (missing) return null;
      throw new Error("read error");
    }
    return null;
  });
  try {
    expect(find("main").hidden).toBe(true);
    item("T-01", ".ticket-row");
    expect(find("nav").hidden).toBe(true);
    click("重新確認傳送");
    click("重新確認傳送");
    await vi.advanceTimersByTimeAsync(0);
    expect(call.mock.calls.filter(([method]) => method === "retry")).toHaveLength(1);
    expect(find(".no-report").textContent).toContain("請查閱主 bot 的會話");
    expect(root.querySelector('[aria-label="重新確認傳送"]')).toBeNull();
    rows[0] = { ...rows[0], delivery: "sending" };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".steps").textContent).toContain("等待主 bot 接收");
    rows[0] = { ...rows[0], delivery: "sent", reportPath: ".bot/tickets/T-01/report.html" };
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".frame").textContent).toContain("無法讀取報告");
    missing = true;
    await vi.advanceTimersByTimeAsync(2500);
    expect(find(".frame").textContent).toContain("找不到已附上的報告");
    click("返回工單列表");
    expect(find("nav").hidden).toBe(false);
  } finally { dispose(); }
});
