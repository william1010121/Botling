// Data files of html_preview / html_render, the 2 MiB document and its transfer in parts.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error jsdom ships without .d.ts
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { Command } from "../../src/contract";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_INPUT_LIMIT, HTML_PART_BYTES, HTML_PARTS_LIMIT } from "../../src/contract/html-render";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { attachHtmlRender, HtmlRenderArgs, renderDocument } from "../../src/core/app-tools/html-render";
import { htmlRenderAnswer, readHtmlRender } from "../../src/core/app-tools/html-render-store";
import { HtmlDrafts } from "../../src/core/bot/html-drafts";
import { renderGet } from "../../src/remote/render";
import { installHtmlRenderTransport } from "../../src/renderer/chat-frame/html-render-transport";
import { fromShell, toShell } from "../../src/renderer/chat-frame/transport";
import { tempDir } from "../helpers";

vi.mock("../../../Web/src/html-render-card", () => ({ setHtmlRenderCard: vi.fn() }));
vi.mock("../../src/renderer/chat-frame/transport", () => ({
  fromShell: vi.fn(), onTransportDisconnect: vi.fn(), toShell: vi.fn(() => true),
}));

const dirs: string[] = [];
const folder = () => { const dir = tempDir("chat-html-data"); dirs.push(dir); return dir; };
beforeEach(() => vi.clearAllMocks());
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const page = "<p>Page</p>";
const put = (dir: string, name: string, content: string | Buffer) => {
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
};
/** The document as the card's sandbox runs it. */
const run = (document: string) => new JSDOM(document, { runScripts: "dangerously" }).window as unknown as {
  botling?: { files: string[]; text(name: string): string; json(name: string): unknown }; document: Document; pwned?: number;
};

it("reads data from any local path: outside the workspace, through links, with any extension", () => {
  const outside = folder(), workspace = folder();
  const real = put(outside, "trace.weird-ext", "outside text");
  symlinkSync(real, join(workspace, "soft.bin"));
  linkSync(real, join(workspace, "hard"));
  const window = run(renderDocument({ html: page, data: [
    { file: real }, { file: join(workspace, "soft.bin") }, { file: join(workspace, "hard"), name: "n" },
  ] }));
  expect(window.botling!.files).toEqual(["trace.weird-ext", "soft.bin", "n"]);
  for (const name of window.botling!.files) expect(window.botling!.text(name)).toBe("outside text");
  expect(() => window.botling!.text("other")).toThrow(/No data file named other.*trace\.weird-ext/);
  // Read once, then gone from the page.
  expect(window.document.querySelectorAll("script[data-botling-data]")).toHaveLength(0);
});

it("keeps hostile bytes inside the data: the page's markup is unchanged and the text comes back exactly", () => {
  const hostile = '</script><script>window.pwned=1</script></SCRIPT ><!--<script>\u2028\u2029"\\ \r\n\t\u001b[31m {"a":"</body>"}';
  const file = put(folder(), "a.log", hostile);
  const document = renderDocument({ html: page, data: [{ file }, { file: put(folder(), "j.json", '{"x":["</script>",1]}') }] });
  const window = run(document);
  expect(window.pwned).toBeUndefined();
  expect(window.botling!.text("a.log")).toBe(hostile);
  expect(window.botling!.json("j.json")).toEqual({ x: ["</script>", 1] });
  expect(window.document.querySelector("p")!.textContent).toBe("Page");
  expect(document.match(/<\/script/gi)!.length).toBe(renderDocument({ html: page, data: [{ file: put(folder(), "b", "") }, { file: put(folder(), "c", "") }] }).match(/<\/script/gi)!.length);
});

it("leaves a page without data with no botling object and no data script", () => {
  const document = renderDocument(page);
  expect(document).not.toContain("data-botling-data");
  expect(run(document).botling).toBeUndefined();
});

it("refuses what is not readable text and the app's credential and key names, without echoing paths", () => {
  const dir = folder();
  const bad = [
    [put(dir, "latin1.txt", Buffer.from([0x61, 0xff, 0x62])), /not UTF-8 text/],
    [put(dir, "bin.dat", Buffer.from([0x61, 0, 0x62])), /not a text file/],
    [put(dir, ".env", "SECRET=1"), /credential and key files/],
    [join(dir, "missing.log"), /cannot read the file \(ENOENT\)/],
    [dir, /not a regular file/],
    ["relative.log", /absolute path/],
  ] as const;
  mkdirSync(join(dir, ".ssh"));
  put(join(dir, ".ssh"), "config", "host");
  symlinkSync(join(dir, ".ssh", "config"), join(dir, "innocent.txt"));
  for (const [file, message] of [...bad, [join(dir, "innocent.txt"), /credential and key files/] as const]) {
    let thrown = "";
    try { renderDocument({ html: page, data: [{ file }] }); } catch (error) { thrown = (error as Error).message; }
    expect(thrown).toMatch(message);
    expect(thrown).not.toContain(dir);
  }
  execFileSync("mkfifo", [join(dir, "pipe")]);
  expect(() => renderDocument({ html: page, data: [{ file: join(dir, "pipe") }] })).toThrow(/not a regular file/);
});

it("needs distinct, plain names and refuses data beside a preview code", () => {
  const one = folder(), two = folder();
  const data = [{ file: put(one, "a.json", "1") }, { file: put(two, "a.json", "2") }];
  expect(() => renderDocument({ html: page, data })).toThrow(/two data files are named "a\.json"/);
  expect(() => renderDocument({ html: page, data: [{ file: put(one, "a&b.log", "x") }] })).toThrow(/give it a name/);
  const args = { requestId: "a", title: "A" };
  expect(HtmlRenderArgs.safeParse({ ...args, html: page, data: [{ file: "/x", name: '"><p>' }] }).success).toBe(false);
  expect(HtmlRenderArgs.safeParse({ ...args, preview: "pv-1", data: [{ file: "/x" }] }).success).toBe(false);
  expect(HtmlRenderArgs.safeParse({ ...args, html: page, data: Array.from({ length: 17 }, () => ({ file: "/x" })) }).success).toBe(false);
});

it("accepts a finished document of exactly 2 MiB, refuses one byte more and names every part", () => {
  const dir = folder(), data = [{ file: join(dir, "d.log") }];
  const size = (bytes: number) => { put(dir, "d.log", "a".repeat(bytes)); return renderDocument({ html: page, data }); };
  const room = CHAT_HTML_DOCUMENT_LIMIT - Buffer.byteLength(size(1)) + 1;
  expect(Buffer.byteLength(size(room))).toBe(CHAT_HTML_DOCUMENT_LIMIT);
  expect(() => size(room + 1)).toThrow(/at most 2 MiB.*data d\.log [\d.]+ KiB, inline html [\d.]+ KiB.*total \d+ KiB/);
  // A file that alone is larger than the document is refused from its size, never cut.
  put(dir, "d.log", "a".repeat(CHAT_HTML_DOCUMENT_LIMIT + 1));
  put(dir, "e.log", "bb");
  expect(() => renderDocument({ html: page, data: [...data, { file: join(dir, "e.log") }] })).toThrow(/data d\.log 2048 KiB, data e\.log/);
});

it("takes a local page and a single script far over 48 KiB, and keeps inline html at 48 KiB", () => {
  const project = folder(), workspace = { project, artifacts: join(project, "artifacts") };
  put(project, "lib.js", "window.n=1;//" + "x".repeat(700 * 1024));
  const file = put(project, "p.html", '<script src="lib.js"></script><p>' + "y".repeat(100 * 1024) + "</p>");
  const document = renderDocument({ file }, workspace);
  expect(Buffer.byteLength(document)).toBeGreaterThan(800 * 1024);
  expect(() => renderDocument("x".repeat(HTML_INPUT_LIMIT + 1))).toThrow(/48 KiB/);
  put(project, "lib.js", "x".repeat(CHAT_HTML_DOCUMENT_LIMIT));
  const d = put(project, "d.csv", "1,2\n");
  expect(() => renderDocument({ file, data: [{ file: d }] }, workspace)).toThrow(/data d\.csv.*html file 100 KiB, asset lib\.js 2048 KiB/);
});

it("draws one saved page with different data as different cards", () => {
  const project = folder(), workspace = { project, artifacts: join(project, "artifacts") };
  const file = put(project, "template.html", "<div id=o></div><script>o.textContent=botling.json('data.json').name</script>");
  const sidecars = folder(), drafts = new HtmlDrafts();
  const documents = ["one", "two"].map((name, i) => {
    const data = [{ file: put(project, `${name}.json`, JSON.stringify({ name })), name: "data.json" }];
    const document = renderDocument({ file, data }, workspace);
    expect(run(document).document.getElementById("o")!.textContent).toBe(name);
    expect(drafts.preview("m", { file, data }, drafts.start(), { document, contentHeight: 90, pageErrors: [] })).toBe(true);
    attachHtmlRender(sidecars, "m", [], { requestId: `r${i}`, title: name, file, data }, workspace);
    return document;
  });
  expect(documents[0]).not.toBe(documents[1]);
  expect(drafts.view()).toHaveLength(2);
});

/** A document of `bytes` bytes that the card accepts, as base64. */
function stored(bytes: number): string {
  const document = renderDocument(page);
  return Buffer.from(document.replace("</body>", " ".repeat(bytes - Buffer.byteLength(document)) + "</body>")).toString("base64");
}

it("gives a document that fits a frame whole, a longer one only by parts, each within a frame", () => {
  const whole = stored(HTML_PART_BYTES);
  expect(htmlRenderAnswer(whole)).toEqual({ html: whole });
  expect(htmlRenderAnswer(whole, 0)).toEqual({ html: null });
  expect(htmlRenderAnswer(null)).toEqual({ html: null });
  for (const bytes of [HTML_PART_BYTES + 1, CHAT_HTML_DOCUMENT_LIMIT]) {
    const html = stored(bytes), first = htmlRenderAnswer(html);
    expect(first.html).toBeNull();
    expect(first.split!.parts).toBe(Math.ceil(bytes / HTML_PART_BYTES));
    const parts = Array.from({ length: first.split!.parts }, (_, part) => htmlRenderAnswer(html, part));
    expect(Buffer.concat(parts.map(part => Buffer.from(part.html!, "base64"))).toString("base64")).toBe(html);
    for (const [i, answer] of parts.entries()) {
      // The server's answer frame is 256 KiB.
      expect(Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(64), ok: true, result: answer }))).toBeLessThan(256 * 1024 - 4096);
      expect(editorMessageAllowed("down", { botling: "htmlRender", id: randomUUID(), ...answer }), `part ${i}`).toBe(true);
    }
    expect(htmlRenderAnswer(html, first.split!.parts).html).toBeNull();
  }
  expect(HTML_PARTS_LIMIT).toBe(16);
  const command = { type: "chat.htmlRender", botId: "b", messageId: "m", renderId: "a".repeat(64) };
  expect(Command.safeParse({ ...command, part: 15 }).success).toBe(true);
  for (const part of [16, -1, 0.5, "0"]) expect(Command.safeParse({ ...command, part }).success).toBe(false);
});

/** The chat page's read against a shell that answers each request as `answer` says. */
function transport(answer: (part: number | undefined) => { html: string | null; split?: unknown }) {
  installHtmlRenderTransport();
  const read = vi.mocked(setHtmlRenderCard).mock.calls.at(-1)![2];
  const receive = vi.mocked(fromShell).mock.calls.at(-1)![0];
  const asked: Array<number | undefined> = [];
  vi.mocked(toShell).mockImplementation(message => {
    if (message.botling !== "action" || message.action.type !== "readHtmlRender") return false;
    const { id, part } = message.action as unknown as { id: string; part?: number };
    asked.push(part);
    queueMicrotask(() => receive({ botling: "htmlRender", id, ...answer(part) } as never));
    return true;
  });
  return { read: () => read("b", "m", "r"), asked };
}

it("joins a long document from its parts and shows nothing when a part is missing, short, changed or of another version", async () => {
  const html = stored(3 * HTML_PART_BYTES + 5);
  const good = transport(part => htmlRenderAnswer(html, part));
  await expect(good.read()).resolves.toBe(html);
  expect(good.asked).toEqual([undefined, 0, 1, 2, 3]);
  const changed = Buffer.from(html, "base64");
  changed[2 * HTML_PART_BYTES + 3]! ^= 1;
  const faults: Array<(part: number) => { html: string | null; split?: unknown }> = [
    part => part === 2 ? { html: null } : htmlRenderAnswer(html, part),
    // Same header, other bytes: only the hash of the whole catches it.
    part => part === 2 ? { ...htmlRenderAnswer(html, part), html: changed.subarray(2 * HTML_PART_BYTES, 3 * HTML_PART_BYTES).toString("base64") } : htmlRenderAnswer(html, part),
    part => part === 3 ? { ...htmlRenderAnswer(html, part), html: htmlRenderAnswer(html, part).html!.slice(0, 4) } : htmlRenderAnswer(html, part),
    part => part === 1 ? htmlRenderAnswer(stored(3 * HTML_PART_BYTES + 6), part) : htmlRenderAnswer(html, part),
    part => part === 1 ? { html: htmlRenderAnswer(html, part).html } : htmlRenderAnswer(html, part),
  ];
  for (const fault of faults) await expect(transport(part => part === undefined ? htmlRenderAnswer(html) : fault(part)).read()).resolves.toBeNull();
  // Parts that join and hash correctly still have to be an offline document.
  const online = Buffer.from(changed.toString("utf8").replace("default-src 'none'", "default-src https:"));
  await expect(transport(part => htmlRenderAnswer(online.toString("base64"), part)).read()).resolves.toBeNull();
});

it("still opens a card stored before data files and parts", async () => {
  const dir = folder(), id = createHash("sha256").update("old").digest("hex");
  const html = readFileSync(join(__dirname, "../fixtures/html-render-old-document.html"), "utf8");
  writeFileSync(join(dir, `html-render-${id}.json`), JSON.stringify({ messageId: "m", html }));
  const base64 = readHtmlRender(dir, "m", id)!;
  expect(Buffer.from(base64, "base64").toString("utf8")).toBe(html);
  expect(htmlRenderAnswer(base64)).toEqual({ html: base64 });
  await expect(transport(() => htmlRenderAnswer(base64)).read()).resolves.toBe(base64);
});

it("tells the phone a chart given in parts is too large", async () => {
  const id = "a".repeat(64);
  const host = {
    daemon: {
      chat: async () => ({ messages: [{ id: "m", role: "bot", htmlRenders: [{ id, title: "T" }] }] }) as never,
      htmlRender: async () => ({ tooLarge: true as const }),
    },
    sees: async () => true, paired: () => true,
  };
  await expect(renderGet(host, "b", id)).resolves.toMatchObject({ ok: false, error: { code: "too_large" } });
});
