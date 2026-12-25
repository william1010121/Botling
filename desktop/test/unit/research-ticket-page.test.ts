// @vitest-environment jsdom
// The 研究工單 tab reads tickets as the chat pane does: one list, the merged tickets with their own reports, the report
// that is older than the conclusion, and choosing what goes into a full report. Fixtures are shaped like a real project
// (T-09 with T-10 and T-12 merged into it).
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fileReply, reorganise, ticketBoard } from "../../plugin-sdk/tickets/chat";
import { askFocus, beginFullReport, partFolders, reportFolder, takeFocus, updateFullReport } from "../../plugin-sdk/tickets/full-report";
import { concludedAt, ticketPages } from "../../plugin-sdk/tickets/page";
import { attachReport, createTicket, findReport, listTickets, readReport, reportIn } from "../../plugin-sdk/tickets/store";
import { desktop, tempDir, until } from "../helpers";

afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); });

const file = (folder: string, id: string, conclusion: string, extra: { title?: string; state?: string; open?: string } = {}) =>
  fileReply(folder, { bot: "p", reply: "m" + crypto.randomUUID(), words: conclusion, tag: { id, conclusion, ...extra } });

async function report(folder: string, id: string, heading: string) {
  writeFileSync(join(folder, ".bot", "tickets", id, "report.html"), `<h1>${heading}</h1>`);
  await attachReport(folder, id);
}

/** The report's file time, `offset` ms from now. */
const stamp = (folder: string, id: string, offset: number) => { const at = new Date(Date.now() + offset); utimesSync(join(folder, ".bot", "tickets", id, "report.html"), at, at); };
/** A report written an hour ago, whatever the test's speed. */
const age = (folder: string, id: string) => stamp(folder, id, -3_600_000);

/** T-01 其他資料 with T-02 DB6 and T-03 語音 merged into it, and a conclusion filed since. */
async function merged() {
  const folder = tempDir("ticket-page");
  // The merge happens a minute ago, so what is filed last is later than it on any clock.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 60_000 });
  await file(folder, "new", "IMU 可用", { title: "其他資料", state: "waiting" });
  await file(folder, "new", "DB6 可用", { title: "DB6", state: "done" });
  await file(folder, "new", "語音太少", { title: "語音", state: "waiting" });
  for (const [id, words] of [["T-01", "IMU report"], ["T-02", "DB6 report"], ["T-03", "Speech report"]] as const) await report(folder, id, words);
  await reorganise(folder, [{ op: "merge", from: ["T-02", "T-03"], into: "T-01", conclusion: "IMU 與 DB6 可用" }]);
  vi.useRealTimers();
  await file(folder, "T-01", "DB6 對齊後納入", { open: "準確率還沒量" });
  return folder;
}

it("lists what the chat pane lists, with the merged tickets, their reports and what was filed since", async () => {
  const folder = await merged();
  const pages = ticketPages(folder), board = ticketBoard(folder);
  expect([...pages.keys()]).toEqual(board.map(card => card.id));
  for (const card of board) expect(pages.get(card.id)).toMatchObject({ title: card.title, state: card.state, conclusion: card.conclusion, open: card.open });
  const page = pages.get("T-01")!;
  expect(page.own).toEqual({ title: "其他資料", conclusion: "IMU 可用" });
  expect(page.parts.map(part => [part.id, part.title, part.conclusion, part.report])).toEqual([["T-02", "DB6", "DB6 可用", true], ["T-03", "語音", "語音太少", true]]);
  expect(page.filed.map(row => row.conclusion)).toEqual(["DB6 對齊後納入"]);
  const parts = page.parts.map(part => part.id);
  expect(reportIn(reportFolder(folder, "T-01", "part:0", parts)!)).toBe("<h1>DB6 report</h1>");
  expect(reportIn(reportFolder(folder, "T-01", "part:1", parts)!)).toBe("<h1>Speech report</h1>");
  expect(reportFolder(folder, "T-01", "part:2", parts)).toBeNull();
  expect(reportFolder(folder, "T-01", "version:../../x", parts)).toBeNull();
});

it("marks a report older than the conclusion from the two times, and guesses nothing without them", async () => {
  const folder = await merged();
  age(folder, "T-01");
  expect(ticketPages(folder).get("T-01")!.outdated).toBe(true);
  await report(folder, "T-01", "Written again");
  // A file's time is coarser than Date.now() on Linux: written in the same few milliseconds it can read as older.
  stamp(folder, "T-01", 1_000);
  expect(ticketPages(folder).get("T-01")!.outdated).toBe(false);
  // The same conclusion filed again keeps its time.
  await file(folder, "T-01", "DB6 對齊後納入");
  expect(ticketPages(folder).get("T-01")!.outdated).toBe(false);
  const ticket = listTickets(folder)[0]!;
  expect(concludedAt({ ...ticket, answer: null }, null)).toBeNull();
  // An answer that cites the report was written from it.
  const at = "2026-12-20T00:00:00.000Z";
  expect(concludedAt({ ...ticket, answer: { text: "見 §1", at, cites: [{ section: "s1", rev: 1 }] } }, null)).toBeNull();
  expect(concludedAt({ ...ticket, answer: { text: "可用", at, cites: [] } }, null)).toBe(at);
});

it("keeps the report a full one replaces, and says it is being written until a report is attached", async () => {
  const folder = await merged();
  await beginFullReport(folder, ["T-01", "T-02"]);
  let page = ticketPages(folder).get("T-01")!;
  expect(page.writing).not.toBeNull();
  expect(page.versions).toHaveLength(1);
  await beginFullReport(folder, ["T-01"]);
  await report(folder, "T-01", "Everything");
  page = ticketPages(folder).get("T-01")!;
  expect([page.writing, page.full, page.versions.length]).toEqual([null, true, 1]);
  expect(readReport(folder, "T-01")).toBe("<h1>Everything</h1>");
  expect(reportIn(reportFolder(folder, "T-01", "version:" + page.versions[0]!.name, [])!)).toBe("<h1>IMU report</h1>");
});

it("opens a ticket made before this version, without chat.json", async () => {
  const folder = tempDir("ticket-page-old");
  await createTicket(folder, { requestId: crypto.randomUUID(), text: "哪些資料可以用？", type: "想測的想法", parentId: null, origin: null });
  expect(existsSync(join(folder, ".bot", "tickets", "T-01", "chat.json"))).toBe(false);
  const page = ticketPages(folder).get("T-01")!;
  expect(page).toMatchObject({ title: "哪些資料可以用？", state: "open", made: false, parts: [], filed: [], outdated: false, writing: null, versions: [] });
  expect(existsSync(join(folder, ".bot", "tickets", "T-01", "chat.json"))).toBe(false);
});

it("hands the chat pane's arrow to the tab once", async () => {
  const folder = await merged();
  await askFocus(folder, "T-01");
  expect(takeFocus(folder)).toBe("T-01");
  expect(takeFocus(folder)).toBeNull();
  mkdirSync(join(folder, ".bot", "tickets"), { recursive: true });
  writeFileSync(join(folder, ".bot", "tickets", ".focus.json"), JSON.stringify({ id: "T-01", at: Date.now() - 61_000 }));
  expect(takeFocus(folder)).toBeNull();
});

/** The built tab on `folder`, as the app loads it, opened at T-01 by the chat pane's arrow; `sent`: what it sent the coordinator. */
async function mount(folder: string, sent: string[][] = [], deliver: () => Promise<string> = async () => "sending") {
  const plugin = join(desktop, "out", "builtin-plugins", "botling.tickets");
  const host = await import(/* @vite-ignore */ join(plugin, "dist", "host.mjs"));
  const methods = new Map<string, (params: object) => Promise<unknown>>();
  host.activate({
    bots: { list: async () => [{ id: "p", role: "manager" }], folder: async () => folder },
    engines: { cli: async () => null }, live: { watch: async () => [], unwatch: async () => {} },
    plugin: { dir: plugin }, subscriptions: [],
    tickets: {
      deliver: async (_bot: string, said: string, context: string) => { sent.push([said, context]); return deliver(); },
      workerCapacity: async () => ({ limit: 4, running: 0, queuedTaskIds: [] }),
    },
    ui: { expose: (name: string, run: (params: object) => Promise<unknown>) => { methods.set(name, run); return { dispose() {} }; }, emit() {} },
  });
  const { activate } = await import(/* @vite-ignore */ join(plugin, "dist", "web.js"));
  const root = document.createElement("div");
  document.body.append(root);
  let dispose = () => {};
  await askFocus(folder, "T-01");
  activate({
    context: { botId: "p" },
    host: { call: async (method: string, params: object) => structuredClone(await methods.get(method)!(params) ?? null) },
    panels: { register: (_id: string, mount: (el: HTMLElement) => () => void) => { dispose = mount(root); } },
  });
  return { root, dispose: () => dispose() };
}

it("shows the ticket the arrow named and asks for a full report of what stays ticked", async () => {
  const folder = await merged();
  const sent: string[][] = [];
  const { root, dispose } = await mount(folder, sent);
  try {
    await until(() => root.querySelector(".meta .id")?.textContent === "T-01");
    expect([...root.querySelectorAll(".path-row b")].map(node => node.textContent)).toEqual(["之後收進來", "其他資料", "DB6", "語音"]);
    // The row of what was filed since does not say again the conclusion shown above it.
    const shown = root.querySelector(".conclusion")!.textContent!;
    expect(root.querySelector(".path-row.fresh .path-text")!.textContent).not.toContain(shown);
    expect(root.querySelector(".list .doc-mark")).not.toBeNull();
    expect(root.textContent).not.toContain("等待主 bot");
    [...root.querySelectorAll<HTMLButtonElement>("button.make")].at(-1)!.click();
    const boxes = () => [...root.querySelectorAll<HTMLInputElement>(".pick-row input")];
    expect(boxes().map(box => box.checked)).toEqual([true, true, true, true]);
    expect(root.querySelector(".pick-row span")!.textContent).not.toContain(shown);
    boxes()[3]!.click();
    root.querySelector<HTMLButtonElement>(".make-line button")!.click();
    await until(() => sent.length === 1);
    const [said, context] = sent[0]!;
    expect(said).toContain("寫進去：");
    expect(said!.split("不用寫：")[1]).toContain("T-03 語音");
    expect(said!.split("不用寫：")[0]).toContain("T-02 DB6");
    expect(context).toContain("〔研究工單 T-01 完整報告〕");
    // A row filed since is named by the time its reply has in data/chat.md (UTC), whatever the list shows.
    expect(said).toContain("之後收進來（" + ticketPages(folder).get("T-01")!.filed[0]!.at.slice(0, 16));
    expect(JSON.parse(readFileSync(join(folder, ".bot", "tickets", "T-01", "full.json"), "utf8"))).toMatchObject({ tickets: ["T-01"] });
    // "sending" is the usual answer: the report is under way, and nothing says the request may not have arrived.
    await until(() => root.querySelector(".writing")?.textContent?.includes("完整報告撰寫中") === true);
    expect(JSON.parse(readFileSync(join(folder, ".bot", "tickets", "T-01", "full.json"), "utf8")).delivery).toBeUndefined();
  } finally { dispose(); }
});

it("keeps the button in sight after a request that did not go, and takes the failure off when asked again", async () => {
  const folder = await merged();
  const full = () => JSON.parse(readFileSync(join(folder, ".bot", "tickets", "T-01", "full.json"), "utf8"));
  const answers = ["failed", "sending"];
  const { root, dispose } = await mount(folder, [], async () => answers.shift()!);
  const ask = () => {
    [...root.querySelectorAll<HTMLButtonElement>("button.make")].at(-1)!.click();
    root.querySelector<HTMLButtonElement>(".make-line button")!.click();
  };
  try {
    await until(() => root.querySelector(".meta .id")?.textContent === "T-01");
    ask();
    await until(() => root.querySelector(".writing")?.textContent?.includes("要求沒有送到主 bot") === true);
    expect(root.querySelector("button.make")).not.toBeNull();
    ask();
    await until(() => root.querySelector(".writing")?.textContent?.includes("完整報告撰寫中") === true);
    expect(full().delivery).toBeUndefined();
  } finally { dispose(); }
});

it("records a request that threw as uncertain", async () => {
  const folder = await merged();
  const { root, dispose } = await mount(folder, [], async () => { throw new Error("gone"); });
  try {
    await until(() => root.querySelector(".meta .id")?.textContent === "T-01");
    [...root.querySelectorAll<HTMLButtonElement>("button.make")].at(-1)!.click();
    root.querySelector<HTMLButtonElement>(".make-line button")!.click();
    const full = join(folder, ".bot", "tickets", "T-01", "full.json");
    await until(() => existsSync(full) && JSON.parse(readFileSync(full, "utf8")).delivery === "uncertain");
  } finally { dispose(); }
});

it("jumps to a section of the ticket's own report while it is opened from its row", async () => {
  const folder = await merged();
  writeFileSync(join(folder, ".bot", "tickets", "T-01", "report.html"), '<section id="s1"><h2>通道</h2><p>8</p></section>');
  await attachReport(folder, "T-01");
  const { root, dispose } = await mount(folder);
  try {
    await until(() => root.querySelector(".meta .id")?.textContent === "T-01");
    root.querySelector<HTMLButtonElement>('.path-row[data-row="own"] button[aria-label^="開"]')!.click();
    await until(() => !!root.querySelector("iframe"));
    // report.html sits on the tab's background (dark in the dark theme), and its own styles come after.
    expect(root.querySelector("iframe")!.srcdoc).toContain("<head><style>:root{");
    expect(root.querySelector("iframe")!.srcdoc).toContain("html{background:var(--bubble);color:var(--text)}</style>");
    const posted = vi.spyOn(root.querySelector("iframe")!.contentWindow!, "postMessage").mockImplementation(() => {});
    root.querySelector<HTMLButtonElement>(".secpick")!.click();
    [...root.querySelectorAll<HTMLButtonElement>(".secrow button")][0]!.click();
    expect(posted.mock.calls).toEqual([[{ type: "botling.report-jump", id: "s1" }, "*"]]);
  } finally { dispose(); }
});

it("does not call a later report the full one after its request failed or was dismissed, and keeps the report again", async () => {
  const folder = await merged();
  const page = () => ticketPages(folder).get("T-01")!;
  await beginFullReport(folder, ["T-01"]);
  await updateFullReport(folder, "T-01", { dismissed: true });
  await report(folder, "T-01", "Ordinary");
  expect(page().full).toBe(false);
  await beginFullReport(folder, ["T-01"]);
  expect(page().versions).toHaveLength(2);
  await updateFullReport(folder, "T-01", { delivery: "failed" });
  await report(folder, "T-01", "Ordinary again");
  expect(page().full).toBe(false);
});

it("keeps a full report the ticket's own while it is rewritten and after that is dismissed", async () => {
  const folder = await merged();
  const page = () => ticketPages(folder).get("T-01")!;
  await beginFullReport(folder, ["T-01"]);
  await report(folder, "T-01", "Everything");
  await beginFullReport(folder, ["T-01"]);
  expect([page().full, !!page().writing]).toEqual([true, true]);
  await updateFullReport(folder, "T-01", { dismissed: true });
  expect([page().full, page().writing]).toEqual([true, null]);
  // Asked once more, the copy kept of it is still marked as a full one.
  await beginFullReport(folder, ["T-01"]);
  expect(page().versions.map(version => version.full)).toEqual([true, true, false]);
});

it("keeps the time a full report was written", async () => {
  const folder = await merged();
  const written = () => JSON.parse(readFileSync(join(folder, ".bot", "tickets", "T-01", "full.json"), "utf8")).writtenAt as string;
  await beginFullReport(folder, ["T-01"]);
  await report(folder, "T-01", "Everything");
  const first = written();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
  await report(folder, "T-01", "Everything, a typo fixed");
  vi.useRealTimers();
  expect(written()).toBe(first);
});

it("keeps the ticket's own work record through a second merge", async () => {
  const folder = await merged();
  await file(folder, "new", "時鐘差 3 ms", { title: "時鐘" });
  await reorganise(folder, [{ op: "merge", from: ["T-04"], into: "T-01", conclusion: "全部可用" }]);
  expect(ticketPages(folder).get("T-01")!.own).toEqual({ title: "其他資料", conclusion: "IMU 可用" });
});

it("takes a merge made in the tab back from the line that said it", async () => {
  const folder = await merged();
  await file(folder, "new", "時鐘差 3 ms", { title: "時鐘" });
  const { root, dispose } = await mount(folder);
  const press = (selector: string, text = "") => [...root.querySelectorAll<HTMLButtonElement>(selector)]
    .find(node => node.textContent!.includes(text))!.click();
  try {
    await until(() => root.querySelector(".meta .id")?.textContent === "T-01");
    press('button[aria-label="類型、主題與合併"]');
    press(".merge-in", "併進來");
    await until(() => !!root.textContent?.includes("併進 T-01"));
    press(".merge-in", "時鐘");
    await until(() => !!root.querySelector('#notice button[aria-label="復原這次合併"]'));
    expect(ticketBoard(folder).map(card => card.id)).toEqual(["T-01"]);
    press('#notice button[aria-label="復原這次合併"]');
    await until(() => ticketBoard(folder).length === 2);
    expect(ticketBoard(folder).map(card => card.id)).toEqual(["T-01", "T-04"]);
    await until(() => root.querySelector("#notice")!.textContent === "T-04 已分開");
  } finally { dispose(); }
});

it("does not take back another change in place of the merge it offers to undo", async () => {
  const folder = await merged();
  await file(folder, "new", "時鐘差 3 ms", { title: "時鐘" });
  await file(folder, "new", "阻抗偏高", { title: "阻抗" });
  const { root, dispose } = await mount(folder);
  const press = (selector: string, text = "") => [...root.querySelectorAll<HTMLButtonElement>(selector)]
    .find(node => node.textContent!.includes(text))!.click();
  const titles = () => ticketBoard(folder).map(card => [card.id, card.title]);
  try {
    await until(() => root.querySelector(".meta .id")?.textContent === "T-01");
    press('button[aria-label="類型、主題與合併"]');
    press(".merge-in", "併進來");
    await until(() => !!root.textContent?.includes("併進 T-01"));
    press(".merge-in", "時鐘");
    await until(() => !!root.querySelector('#notice button[aria-label="復原這次合併"]'));
    // The project's bot changes another ticket before the undo is pressed.
    await reorganise(folder, [{ op: "set", id: "T-05", title: "電極阻抗" }]);
    press('#notice button[aria-label="復原這次合併"]');
    await until(() => root.querySelector("#notice")!.textContent === "併單之後工單又改過，沒辦法復原這次合併。");
    expect(root.querySelector("#notice button")).toBeNull();
    expect(titles()).toEqual([["T-01", "其他資料"], ["T-05", "電極阻抗"]]);
  } finally { dispose(); }
});

it("reaches no report through a linked folder, at any level", async () => {
  const folder = await merged();
  const tickets = join(folder, ".bot", "tickets", "T-01"), outside = tempDir("ticket-page-outside");
  writeFileSync(join(outside, "report.html"), "<h1>outside</h1>");
  await beginFullReport(folder, ["T-01"]);
  const version = ticketPages(folder).get("T-01")!.versions[0]!.name;
  const linked = (path: string) => { rmSync(path, { recursive: true, force: true }); symlinkSync(outside, path); };
  linked(join(tickets, "merged", "T-02"));
  linked(join(tickets, "versions", version));
  expect(findReport(join(tickets, "merged", "T-02", "report.html"))).toBeNull();
  expect(() => reportFolder(folder, "T-01", "version:" + version, [])).toThrow(/real ticket directory/);
  expect(partFolders(folder, "T-01", ["T-02"])).toEqual([null]);
  expect(ticketPages(folder).get("T-01")!.versions).toEqual([]);
});
