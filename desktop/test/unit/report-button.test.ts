// A reply that links a .md or .html report in an artifacts folder gets a button the user may press, never a preview
// (2026-11-21, the user: "a .md needs no preview; a .md or .html report gets a button I choose to press"). The core
// hands the chat card data with no `src` (nothing to load into a frame) and `report` (which kind); the chat draws the
// button (Web/src/report-button.ts); the button's press opens the report through `link.open` with `report: true`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { cardData, linkedCards, previewCards } from "../../src/core/page-preview";
import { linkOpenWay } from "../../src/main/report-preview";

const dir = mkdtempSync(join(tmpdir(), "report-button-"));
const artifacts = join(dir, "artifacts");
mkdirSync(artifacts);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const md = join(artifacts, "findings.md");
const html = join(artifacts, "findings.html");
writeFileSync(md, "# 發現\n\n內容");
writeFileSync(html, "<!doctype html><h1>報告</h1>");
const link = (file: string, label = "報告") => `[${label}](${pathToFileURL(file).href})`;

describe("a linked report is a button, not a preview", () => {
  it("a .md link: no src (nothing to preview), report kind md, still titled by its heading", () => {
    const [card] = linkedCards(link(md)).map((data) => JSON.parse(data));
    expect(card).toMatchObject({ report: "md", title: "發現", name: "findings.md", missing: false, url: pathToFileURL(md).href });
    expect(card).not.toHaveProperty("src");
  });

  it("an .html link: no src either, report kind html", () => {
    const [card] = linkedCards(link(html, "競品比較")).map((data) => JSON.parse(data));
    expect(card).toMatchObject({ report: "html", title: "競品比較", name: "findings.html", missing: false });
    expect(card).not.toHaveProperty("src");
  });

  it("previewCards (what a message view carries) has the same button data for both", () => {
    const cards = previewCards({ role: "bot", text: `${link(md)} ${link(html)}` }, true)!.map((data) => JSON.parse(data));
    expect(cards.map((card) => card.report)).toEqual(["md", "html"]);
    for (const card of cards) expect(card).not.toHaveProperty("src");
  });

  it("a .md named by a <show> card is not previewed either; an .html named so keeps the preview the bot asked for", () => {
    expect(JSON.parse(cardData(JSON.stringify({ path: md }))).src).toBeUndefined();
    expect(JSON.parse(cardData(JSON.stringify({ path: html }))).src).toMatch(/^botling-card:\/\/preview\//);
  });

  it("a report that is not there is marked missing, and gets no src", () => {
    const gone = join(artifacts, "gone.md");
    expect(linkedCards(link(gone))).toEqual([]);
    expect(JSON.parse(cardData(JSON.stringify({ path: gone }))).missing).toBe(true);
    expect(JSON.parse(cardData(JSON.stringify({ path: gone }))).report).toBeUndefined();
    expect(JSON.parse(cardData(JSON.stringify({ path: gone, report: "md" }), true)).report).toBeUndefined();
  });
});

describe("pressing the button opens the report in the app's own view", () => {
  it("report: true sends an artifacts .html to the preview view (a user's press), and .md to the Markdown view", () => {
    expect(linkOpenWay({ url: "file:///p/artifacts/r.html", source: "user", preview: false, reveal: false, report: true })).toBe("preview");
    expect(linkOpenWay({ url: "file:///p/artifacts/r.md", source: "user", preview: false, reveal: false, report: true })).toBe("markdown");
  });
  it("report: true never previews a web link or another file; ordinary clicks keep their route", () => {
    expect(linkOpenWay({ url: "https://example.com/a.html", source: "user", preview: false, reveal: false, report: true })).toBe("open");
    expect(linkOpenWay({ url: "file:///p/artifacts/a.pdf", source: "user", preview: false, reveal: false, report: true })).toBe("open");
    expect(linkOpenWay({ url: "file:///p/artifacts/r.html", source: "user", preview: false, reveal: false })).toBe("open");
    expect(linkOpenWay({ url: "file:///p/artifacts/r.html", source: "user", preview: false, reveal: true, report: true })).toBe("open");
  });
  it("report: true from anything but a user's press (a component's postMessage) never reaches the report view", () => {
    expect(linkOpenWay({ url: "file:///p/artifacts/r.html", source: "component", preview: false, reveal: false, report: true })).toBe("open");
  });
});

describe("wiring", () => {
  const read = (path: string) => readFileSync(join(__dirname, "../..", path), "utf8");
  it("the chat frame turns the button's action into link.open with report: true, from a user's press only", () => {
    const frame = read("src/renderer/chat-frame/ChatFrame.tsx");
    expect(frame).toMatch(/case "openReport"/);
    // The action is dropped unless the shim saw the user's own press, and it is sent as the user's.
    const branch = frame.slice(frame.indexOf('case "openReport"'), frame.indexOf("return;", frame.indexOf('case "openReport"')));
    expect(branch).toMatch(/message\.linkSource === "user" &&/);
    expect(branch).toMatch(/report: true, source: "user"/);
    expect(branch).not.toMatch(/"component"/);
    const shim = read("src/renderer/chat-frame/shim.ts");
    expect(shim).toMatch(/openReport/);
  });
  it("the contract and main carry report through", () => {
    expect(read("src/contract/commands.ts")).toMatch(/type: z\.literal\("link\.open"\)[^\n]*report: z\.boolean\(\)\.optional\(\)/);
    expect(read("src/main/commands/links.ts")).toMatch(/cmd\.report\s*===\s*true/);
    // main refuses a report press that is not the user's, before it asks the core whether the link is in the chat.
    const main = read("src/main/commands/links.ts");
    const open = main.slice(main.indexOf("async function openOrdinaryLink"), main.indexOf('core.call({type:"link.authorize",source'));
    expect(open).toMatch(/if \(report && source !== "user"\) throw/);
  });
});
