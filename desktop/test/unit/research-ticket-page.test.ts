// @vitest-environment jsdom
// The 研究工單 tab reads tickets as the chat pane does: one list, the merged tickets with their own reports, the report
// that is older than the conclusion, and choosing what goes into a full report. Fixtures are shaped like a real project
// (T-09 with T-10 and T-12 merged into it).
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { fileReply, reorganise, ticketBoard } from "../../plugin-sdk/tickets/chat";
import { askFocus, beginFullReport, reportFolder, takeFocus } from "../../plugin-sdk/tickets/full-report";
import { concludedAt, ticketPages } from "../../plugin-sdk/tickets/page";
import { attachReport, createTicket, listTickets, readReport, reportIn } from "../../plugin-sdk/tickets/store";
import { desktop, tempDir, until } from "../helpers";

afterEach(() => { document.body.replaceChildren(); });

const file = (folder: string, id: string, conclusion: string, extra: { title?: string; state?: string; open?: string } = {}) =>
  fileReply(folder, { bot: "p", reply: "m" + crypto.randomUUID(), words: conclusion, tag: { id, conclusion, ...extra } });

async function report(folder: string, id: string, heading: string) {
  writeFileSync(join(folder, ".bot", "tickets", id, "report.html"), `<h1>${heading}</h1>`);
  await attachReport(folder, id);
}

/** A report written an hour ago, whatever the test's speed. */
const age = (folder: string, id: string) => utimesSync(join(folder, ".bot", "tickets", id, "report.html"), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));

/** T-01 其他資料 with T-02 DB6 and T-03 語音 merged into it, and a conclusion filed since. */
async function merged() {
  const folder = tempDir("ticket-page");
  await file(folder, "new", "IMU 可用", { title: "其他資料", state: "waiting" });
  await file(folder, "new", "DB6 可用", { title: "DB6", state: "done" });
  await file(folder, "new", "語音太少", { title: "語音", state: "waiting" });
  for (const [id, words] of [["T-01", "IMU report"], ["T-02", "DB6 report"], ["T-03", "Speech report"]] as const) await report(folder, id, words);
  await reorganise(folder, [{ op: "merge", from: ["T-02", "T-03"], into: "T-01", conclusion: "IMU 與 DB6 可用" }]);
  await new Promise(done => setTimeout(done, 5));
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
  writeFileSync(join(folder, ".bot", "tickets", ".focus.json"), JSON.stringify({ id: "T-01", at: "2020-01-01T00:00:00Z" }));
  expect(takeFocus(folder)).toBeNull();
});

it("shows the ticket the arrow named and asks for a full report of what stays ticked", async () => {
  const folder = await merged();
  const plugin = join(desktop, "out", "builtin-plugins", "botling.tickets");
  const host = await import(/* @vite-ignore */ join(plugin, "dist", "host.mjs"));
  const methods = new Map<string, (params: object) => Promise<unknown>>(), sent: string[][] = [];
  host.activate({
    bots: { list: async () => [{ id: "p", role: "manager" }], folder: async () => folder },
    engines: { cli: async () => null }, live: { watch: async () => [], unwatch: async () => {} },
    plugin: { dir: plugin }, subscriptions: [],
    tickets: {
      deliver: async (_bot: string, said: string, context: string) => { sent.push([said, context]); return "sent"; },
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
    expect(JSON.parse(readFileSync(join(folder, ".bot", "tickets", "T-01", "full.json"), "utf8"))).toMatchObject({ tickets: ["T-01"] });
    await until(() => root.querySelector(".writing")?.textContent?.includes("完整報告撰寫中") === true);
  } finally { dispose(); }
});
