// The Markdown report on disk: `.bot/tickets/T-xx/report.md` and the card files it places (`cards/<name>.html`). The
// host reads them through one checked descriptor each, within their limits, and `report` hashes each section with its cards.
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { desktop, tempDir } from "../helpers";
import {
  answerQuestion, attachReport, createTicket, listTickets, readReport, readReportCard,
} from "../../builtin-plugins/botling.tickets/src/store";
import { reportMdSections } from "../../builtin-plugins/botling.tickets/src/report-md-sections";

vi.mock("node:fs", async original => ({ ...await original<typeof fs>() }));
afterEach(() => { vi.restoreAllMocks(); });

const cli = join(desktop, "out", "builtin-plugins", "botling.tickets", "bin", "ticket.mjs");
const exec = promisify(execFile);
const KiB = 1024;
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const card = (body: string) => `<!doctype html><html><body>${body}</body></html>`;

async function project(name: string) {
  const folder = tempDir(name);
  const created = await createTicket(folder, { requestId: randomUUID(), text: "固定碼流能不能修好字？", type: "不懂的問題", parentId: null });
  const dir = join(folder, ".bot", "tickets", created.id);
  const write = (file: string, text: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  return { folder, id: created.id, dir, write };
}

const REPORT = [
  "## 先講答案 {#s1}", "", "能修回一部分。", "", "<render file=\"cards/s1.html\"/>", "",
  "### 細看 {#s1a}", "", "內層。", "", "<render file=\"cards/inner.html\"/>", "",
  "## 架構 {#s2}", "", "<render file=\"cards/s2.html\"/>", "",
].join("\n");

it("reads report.md, when it is there, in place of report.html, with a hash for each card it places", async () => {
  const { folder, id, write } = await project("report-md-read");
  write("report.html", "<section id=\"old\"><h2>舊</h2></section>");
  await attachReport(folder, id);
  expect(readReport(folder, id)).toBe("<section id=\"old\"><h2>舊</h2></section>");
  write("report.md", REPORT);
  write("cards/s1.html", card("一"));
  write("cards/inner.html", card("內"));
  const read = readReport(folder, id);
  expect(read).toEqual({
    format: "md", md: b64(REPORT),
    cards: [{ name: "s1", hash: expect.stringMatching(/^[0-9a-f]{16}$/) }, { name: "inner", hash: expect.any(String) }, { name: "s2", hash: null }],
  });
  expect(readReportCard(folder, id, "s1")).toBe(b64(card("一")));
  expect(readReportCard(folder, id, "s2")).toBeNull();
  expect(() => readReportCard(folder, id, "../report")).toThrow(/card name/);
  expect(() => readReportCard(folder, id, "s1.html")).toThrow(/card name/);
  write("cards/s1.html", card("二"));
  const next = readReport(folder, id) as { cards: { hash: string | null }[] };
  expect(next.cards[0]!.hash).not.toBe((read as { cards: { hash: string | null }[] }).cards[0]!.hash);
});

it("places no card for a card line whose name is not a card name, and keeps reportPath to the two report files", async () => {
  const { folder, id, dir, write } = await project("report-md-names");
  write("report.md", "## 一 {#s1}\n\n<render file=\"cards/a b.html\"/>\n\n<render file=\"cards/../x.html\"/>\n");
  await expect(attachReport(folder, id)).resolves.toMatchObject({ added: ["s1"] });
  expect(readReport(folder, id)).toEqual({ format: "md", md: expect.any(String), cards: [] });
  const file = join(dir, "ticket.json");
  const saved = JSON.parse(readFileSync(file, "utf8")) as { ticket: { reportPath: string } };
  expect(saved.ticket.reportPath).toBe(`.bot/tickets/${id}/report.md`);
  for (const path of ["../x", `.bot/tickets/${id}/notes.md`, `.bot/tickets/T-99/report.md`]) {
    writeFileSync(file, JSON.stringify({ ...saved, ticket: { ...saved.ticket, reportPath: path } }));
    expect(() => readReport(folder, id)).toThrow();
  }
});

it("reads nothing before the report is attached", async () => {
  const { folder, id, write } = await project("report-md-unattached");
  write("report.md", REPORT);
  write("cards/s1.html", card("一"));
  expect(readReport(folder, id)).toBeNull();
  expect(readReportCard(folder, id, "s1")).toBeNull();
});

it("records Markdown sections, and a changed card marks only the section that places it", async () => {
  const { folder, id, dir, write } = await project("report-md-attach");
  write("report.md", REPORT);
  write("cards/s1.html", card("一"));
  write("cards/inner.html", card("內"));
  await expect(attachReport(folder, id)).rejects.toThrow("report.md places missing card files: cards/s2.html.");
  write("cards/s2.html", card("架構"));
  await expect(attachReport(folder, id)).resolves.toMatchObject({ added: ["s1", "s1a", "s2"], sections: 3 });
  let [row] = listTickets(folder);
  expect(row!.reportPath).toBe(`.bot/tickets/${id}/report.md`);
  expect(row!.sections.map(section => [section.id, section.title])).toEqual([["s1", "先講答案"], ["s1a", "細看"], ["s2", "架構"]]);
  await answerQuestion(folder, id, { q: 1, text: "能修回一部分。", cites: ["s1", "s1a"] });
  write("cards/inner.html", card("內，改過"));
  await expect(attachReport(folder, id)).resolves.toMatchObject({ changed: ["s1a"] });
  write("cards/s2.html", card("架構，改過"));
  write("report.md", REPORT.replace("內層。", "內層。 \n"));
  await expect(attachReport(folder, id)).resolves.toMatchObject({ changed: ["s2"] });
  // report.html is the report again once report.md is gone.
  unlinkSync(join(dir, "report.md"));
  write("report.html", "<section id=\"s9\"><h2>回到 HTML</h2></section>");
  await expect(attachReport(folder, id)).resolves.toMatchObject({ added: ["s9"], removed: ["s1", "s1a", "s2"] });
  [row] = listTickets(folder);
  expect(row!.reportPath).toBe(`.bot/tickets/${id}/report.html`);
});

it("hashes only a section's own lines and cards: code, lists and quotes place nothing and start no section", () => {
  const cards = new Map([["a", "A"], ["b", "B"]]);
  const sections = (text: string, read = (name: string) => cards.get(name) ?? null) => reportMdSections(text, read);
  const base = "## 一 {#s1}\n\n文字\n\n<render file=\"cards/a.html\"/>\n\n### 二 {#s2}\n\n<render file=\"cards/b.html\"/>\n";
  const [one, two] = sections(base);
  expect([one!.id, two!.id]).toEqual(["s1", "s2"]);
  // The nested section's card counts only for it.
  const changedB = sections(base, name => name === "b" ? "B2" : cards.get(name) ?? null);
  expect(changedB[0]!.hash).toBe(one!.hash);
  expect(changedB[1]!.hash).not.toBe(two!.hash);
  const changedA = sections(base, name => name === "a" ? "A2" : cards.get(name) ?? null);
  expect(changedA[0]!.hash).not.toBe(one!.hash);
  expect(changedA[1]!.hash).toBe(two!.hash);
  // Whitespace runs count as one space; a missing card is not the same as a present one.
  expect(sections(base.replace("文字", "文字  ").replace(/\n/g, "\r\n"))[0]!.hash).toBe(one!.hash);
  expect(sections(base, () => null)[0]!.hash).not.toBe(one!.hash);
  const quiet = sections("## 一 {#s1}\n\n```\n## 假 {#fake}\n<render file=\"cards/a.html\"/>\n```\n\n- ## 清單 {#list}\n\n> ## 引用 {#quote}\n");
  expect(quiet.map(section => section.id)).toEqual(["s1"]);
  expect(sections("## 一 {#s1}\n\n```\n<render file=\"cards/a.html\"/>\n```\n", () => { throw new Error("read"); })).toHaveLength(1);
  // An invalid id is no section; the first of two equal ids is.
  expect(sections("## 壞 {#1bad}\n\n## 好 {#ok}\n\n## 又一個 {#ok}\n").map(section => [section.id, section.title])).toEqual([["ok", "好"]]);
  expect(sections("## **粗體** `碼` {#s1}\n")[0]!.title).toBe("粗體 碼");
  // A details block with an id is a section titled by its summary, nested in the one around it.
  const folded = sections("## 一 {#s1}\n\n<details id=\"more\"><summary>更多</summary>\n\n<render file=\"cards/a.html\"/>\n</details>\n");
  expect(folded.map(section => [section.id, section.title])).toEqual([["s1", "一"], ["more", "更多"]]);
});

it("refuses report.md past 128 KiB, a card past 128 KiB, and the report with its cards past 512 KiB", async () => {
  const { folder, id, write } = await project("report-md-limits");
  write("report.html", "<h2>x</h2>");
  await attachReport(folder, id);
  write("report.md", "## 一 {#s1}\n\n" + "字".repeat(Math.floor((128 * KiB - 20) / 3)));
  expect(Buffer.byteLength(readFileSync(join(folder, ".bot/tickets", id, "report.md")))).toBeLessThanOrEqual(128 * KiB);
  expect(readReport(folder, id)).toMatchObject({ format: "md" });
  write("report.md", "x".repeat(128 * KiB + 1));
  expect(() => readReport(folder, id)).toThrow(/size limit/);
  write("cards/big.html", "x".repeat(128 * KiB));
  write("report.md", "<render file=\"cards/big.html\"/>\n");
  expect(readReport(folder, id)).toMatchObject({ cards: [{ name: "big", hash: expect.any(String) }] });
  // The largest legal card fits one plugin reply: base64 of 128 KiB, well under the 256 KiB frame.
  expect(readReportCard(folder, id, "big")!.length).toBeLessThan(180 * KiB);
  // A card past its limit is refused when attached; the tab draws it as missing and the rest of the report as it is.
  write("cards/big.html", "x".repeat(128 * KiB + 1));
  write("cards/ok.html", card("ok"));
  write("report.md", "<render file=\"cards/big.html\"/>\n<render file=\"cards/ok.html\"/>\n");
  expect(readReport(folder, id)).toMatchObject({ cards: [{ name: "big", hash: null }, { name: "ok", hash: expect.any(String) }] });
  expect(() => readReportCard(folder, id, "big")).toThrow(/size limit/);
  await expect(attachReport(folder, id)).rejects.toThrow(/size limit/);
  const names = ["a", "b", "c", "d"];
  for (const name of names) write(`cards/${name}.html`, "x".repeat(128 * KiB - 100));
  write("report.md", names.map(name => `<render file="cards/${name}.html"/>`).join("\n") + "\n");
  expect(readReport(folder, id)).toMatchObject({ cards: names.map(name => ({ name })) });
  write("cards/e.html", "x".repeat(1000));
  write("cards/f.html", "x");
  write("report.md", [...names, "e", "f"].map(name => `<render file="cards/${name}.html"/>`).join("\n") + "\n");
  // The tab leaves out the card that would take the report past 512 KiB, and still draws one that fits after it.
  expect(readReport(folder, id)).toMatchObject({
    cards: [...names.map(name => ({ name, hash: expect.any(String) })), { name: "e", hash: null }, { name: "f", hash: expect.any(String) }],
  });
  await expect(attachReport(folder, id)).rejects.toThrow("report.md and its cards exceed 512 KiB.");
  write("report.md", Array.from({ length: 61 }, (_, n) => `<render file="cards/n${n}.html"/>`).join("\n"));
  expect(() => readReport(folder, id)).toThrow("report.md places 61 cards; at most 60.");
});

it("refuses a card or a cards folder that is a symlink, or a folder swapped while a card is opened", async () => {
  const { folder, id, dir, write } = await project("report-md-links");
  const outside = tempDir("report-md-links-outside");
  write("report.md", "<render file=\"cards/a.html\"/>\n");
  write("cards/a.html", card("a"));
  await attachReport(folder, id);
  writeFileSync(join(outside, "secret.html"), card("secret"));
  unlinkSync(join(dir, "cards", "a.html"));
  symlinkSync(join(outside, "secret.html"), join(dir, "cards", "a.html"));
  expect(() => readReportCard(folder, id, "a")).toThrow();
  expect(readReport(folder, id)).toMatchObject({ cards: [{ name: "a", hash: null }] });
  await expect(attachReport(folder, id)).rejects.toThrow();
  renameSync(join(dir, "cards"), join(outside, "old-cards"));
  mkdirSync(join(outside, "cards"));
  writeFileSync(join(outside, "cards", "a.html"), card("outside"));
  symlinkSync(join(outside, "cards"), join(dir, "cards"));
  expect(() => readReportCard(folder, id, "a")).toThrow(/real cards directory/);
  expect(readReport(folder, id)).toMatchObject({ cards: [{ name: "a", hash: null }] });
  // A card file under a folder of its name, or a FIFO, is not read (and does not block).
  unlinkSync(join(dir, "cards"));
  mkdirSync(join(dir, "cards", "a.html"), { recursive: true });
  expect(() => readReportCard(folder, id, "a")).toThrow(/not a regular file/);
  expect(readReport(folder, id)).toMatchObject({ cards: [{ name: "a", hash: null }] });
  fs.rmdirSync(join(dir, "cards", "a.html"));
  execFileSync("mkfifo", [join(dir, "cards", "a.html")]);
  // First through the CLI in a child with a timeout: an open that blocked on the FIFO fails there rather than hanging
  // this test's own process (the in-process read below is then never reached).
  await expect(exec(process.execPath, [cli, "--project", folder, "report", id], { timeout: 3000 })).rejects.toThrow(/not a regular file/);
  expect(() => readReportCard(folder, id, "a")).toThrow(/not a regular file/);
  unlinkSync(join(dir, "cards", "a.html"));
  writeFileSync(join(dir, "cards", "a.html"), card("a"));
  expect(readReportCard(folder, id, "a")).toBe(b64(card("a")));
  // The cards folder is swapped for a symlink to a folder outside while its card is opened.
  const open = fs.openSync;
  const path = join(dir, "cards", "a.html");
  vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
    if (String(file) === path) {
      vi.restoreAllMocks();
      renameSync(join(dir, "cards"), join(outside, "swapped"));
      mkdirSync(join(outside, "lure"));
      writeFileSync(join(outside, "lure", "a.html"), card("lure"));
      symlinkSync(join(outside, "lure"), join(dir, "cards"));
    }
    return (open as (...args: unknown[]) => number)(file, ...rest);
  }) as typeof fs.openSync);
  expect(() => readReportCard(folder, id, "a")).toThrow("Cards directory changed.");
  // The same swap, but the opened file is still in the folder that was checked: refused by the folder's identity.
  unlinkSync(join(dir, "cards"));
  renameSync(join(outside, "swapped"), join(dir, "cards"));
  vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
    const fd = (open as (...args: unknown[]) => number)(file, ...rest);
    if (String(file) === path) {
      vi.restoreAllMocks();
      renameSync(join(dir, "cards"), join(outside, "swapped-again"));
      mkdirSync(join(dir, "cards"));
      writeFileSync(join(dir, "cards", "a.html"), card("new"));
    }
    return fd;
  }) as typeof fs.openSync);
  expect(() => readReportCard(folder, id, "a")).toThrow("Cards directory changed.");
});

it("attaches report.md from the CLI and prints the sections it found", async () => {
  const { folder, id, write } = await project("report-md-cli");
  write("report.md", "## 一 {#s1}\n\n<render file=\"cards/a.html\"/>\n");
  write("cards/a.html", card("a"));
  const { stdout } = await exec(process.execPath, [cli, "--project", folder, "report", id]);
  expect(JSON.parse(stdout)).toMatchObject({ id, added: ["s1"], sections: 1 });
  unlinkSync(join(folder, ".bot/tickets", id, "cards/a.html"));
  await expect(exec(process.execPath, [cli, "--project", folder, "report", id])).rejects.toMatchObject({
    stderr: expect.stringContaining("report.md places missing card files: cards/a.html."),
  });
});
