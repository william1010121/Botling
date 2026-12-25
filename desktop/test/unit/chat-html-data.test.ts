// Data files of html_preview / html_render (read by name while a card is shown), the 2 MiB page and its transfer in parts.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error jsdom ships without .d.ts
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setHtmlRenderCard } from "../../../Web/src/html-render-card";
import { Command } from "../../src/contract";
import { CHAT_HTML_DOCUMENT_LIMIT, htmlDataTarget, htmlDataUrl, HTML_INPUT_LIMIT, HTML_PART_BYTES, HTML_PARTS_LIMIT, isHtmlSplit, isPassingError, offlineDocument } from "../../src/contract/html-render";
import { TransientRead } from "../../../Web/src/transient-read";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { attachHtmlRender, HtmlRenderArgs, renderDocument } from "../../src/core/app-tools/html-render";
import { captureHtmlPreview } from "../../src/core/app-tools/html-preview-browser";
import { previewChatHtml } from "../../src/core/app-tools/html-preview";
import { htmlDataPath, htmlDraftDataPath, htmlRenderAnswer, readHtmlRender, writeHtmlRender } from "../../src/core/app-tools/html-render-store";
import { HtmlDrafts } from "../../src/core/bot/html-drafts";
import { CHAT_CSP } from "../../src/main/renderer-loading";
import { DaemonLink } from "../../src/remote/daemon-port";
import { renderGet } from "../../src/remote/render";
import { installHtmlRenderTransport } from "../../src/renderer/chat-frame/html-render-transport";
import { fromShell, toShell } from "../../src/renderer/chat-frame/transport";
import { tempDir } from "../helpers";

vi.mock("../../src/core/app-tools/html-preview-browser", () => ({
  captureHtmlPreview: vi.fn(async () => ({ contentHeight: 90, screenshotHeight: 90, png: Buffer.alloc(0) })),
}));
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
/** The document as the card's sandbox runs it, with `files` as what the card answers each request. */
function run(document: string, files: Record<string, string | Buffer> = {}) {
  const asked: string[] = [];
  const dom = new JSDOM(document, {
    runScripts: "dangerously",
    beforeParse(window: any) {
      Object.assign(window, { Blob, TextDecoder });
      window.postMessage = (message: { type?: string; id?: number; name?: string }) => {
        if (message.type !== "botling-data-request") return;
        asked.push(message.name!);
        const content = files[message.name!];
        queueMicrotask(() => window.dispatchEvent(new window.MessageEvent("message", {
          source: window, data: { type: "botling-data", id: message.id, ...(content === undefined ? { error: "gone" } : { blob: new Blob([content as BlobPart]) }) },
        })));
      };
    },
  });
  return { window: dom.window as unknown as { botling?: Botling; document: Document; pwned?: number }, asked };
}
interface Botling { files: string[]; text(name: string): Promise<string>; json(name: string): Promise<unknown>; blob(name: string): Promise<Blob> }

it("puts only the names of the files in the document: no content, no path, and other files make another document", () => {
  const outside = folder();
  const one = put(outside, "one.weird-ext", "SECRET-CONTENT-ONE"), two = put(outside, "two.bin", Buffer.from([0, 0xff]));
  const document = renderDocument({ html: page, data: [{ file: one, name: "d" }, { file: two }] });
  expect(run(document).window.botling!.files).toEqual(["d", "two.bin"]);
  expect(document).not.toContain("SECRET-CONTENT-ONE");
  expect(document).not.toContain(outside);
  expect(renderDocument({ html: page, data: [{ file: two, name: "d" }, { file: two }] })).not.toBe(document);
  const plain = renderDocument(page);
  expect(plain).not.toContain("data-botling-files");
  // No file reader: only a chart's way to open a ticket step.
  expect(Object.keys(run(plain).window.botling!)).toEqual(["openStep"]);
  expect(Object.keys(run(document).window.botling!)).toContain("openStep");
});

it("reads a file by name once, as text, JSON or a Blob, and says which reads cannot work", async () => {
  const dir = folder();
  const data = ["a.log", "j.json", "bin", "latin1", "gone"].map(name => ({ file: put(dir, name, "x"), name }));
  const hostile = '</script><script>window.pwned=1</script>\u2028 中文';
  const { window, asked } = run(renderDocument({ html: page, data }), {
    "a.log": hostile, "j.json": '{"x":["</script>",1]}', bin: Buffer.from([65, 0, 66]), latin1: Buffer.from([0x61, 0xff]),
  });
  const botling = window.botling!;
  await expect(botling.text("a.log")).resolves.toBe(hostile);
  await expect(botling.text("a.log")).resolves.toBe(hostile);
  await expect(botling.json("j.json")).resolves.toEqual({ x: ["</script>", 1] });
  await expect(botling.text("bin")).rejects.toThrow(/bin is not UTF-8 text; read it with botling\.blob/);
  await expect(botling.text("latin1")).rejects.toThrow(/latin1 is not UTF-8 text/);
  await expect(botling.blob("bin").then(blob => blob.size)).resolves.toBe(3);
  await expect(botling.text("gone")).rejects.toThrow("gone");
  await expect(botling.text("other")).rejects.toThrow(/No data file named other.*a\.log/);
  expect(asked).toEqual(["a.log", "j.json", "bin", "latin1", "gone"]);
  expect(window.pwned).toBeUndefined();
});

it("counts a read as out until the page has had what it read", async () => {
  const dir = folder();
  const { window } = run(renderDocument({ html: page, data: [{ file: put(dir, "d", "x"), name: "d" }] }), { d: "x" });
  const reading = () => (window as unknown as { botlingReading(): number }).botlingReading();
  expect(reading()).toBe(0);
  const read = window.botling!.text("d").then(() => reading());
  expect(reading()).toBe(1);
  await expect(read).resolves.toBe(1);
  await vi.waitFor(() => expect(reading()).toBe(0));
});

it("takes any local path, type and size, through links, and refuses only what cannot be read and the key names, without echoing paths", () => {
  const dir = folder(), outside = folder();
  const real = put(outside, "trace.weird-ext", Buffer.from([0, 1, 2]));
  symlinkSync(real, join(dir, "soft"));
  linkSync(real, join(dir, "hard"));
  put(dir, "huge.log", "a".repeat(CHAT_HTML_DOCUMENT_LIMIT + 1));
  expect(() => renderDocument({ html: page, data: ["soft", "hard", "huge.log"].map(name => ({ file: join(dir, name) })) })).not.toThrow();
  mkdirSync(join(dir, ".ssh"));
  put(join(dir, ".ssh"), "config", "host");
  symlinkSync(join(dir, ".ssh", "config"), join(dir, "innocent.txt"));
  execFileSync("mkfifo", [join(dir, "pipe")]);
  // A key name that is only a link to an ordinary file is refused by the name it was given.
  symlinkSync(real, join(dir, ".env.local"));
  for (const [file, message] of [
    [join(dir, ".env.local"), /credential and key files/],
    [put(dir, ".env", "SECRET=1"), /credential and key files/],
    [join(dir, "innocent.txt"), /credential and key files/],
    [join(dir, "missing.log"), /cannot read the file \(ENOENT\)/],
    [dir, /not a regular file/],
    [join(dir, "pipe"), /not a regular file/],
    ["relative.log", /absolute path/],
  ] as const) {
    let thrown = "";
    try { renderDocument({ html: page, data: [{ file }] }); } catch (error) { thrown = (error as Error).message; }
    expect(thrown).toMatch(message);
    expect(thrown).not.toContain(dir);
  }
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

it("reads the original as it is at each open, keeps a copy only when asked, and checks the path again", () => {
  const sidecars = folder(), dir = folder();
  const live = put(dir, "live.log", "before"), kept = put(dir, "kept.log", "before");
  const input = { requestId: "r", title: "T", html: page, data: [{ file: live }, { file: kept, copy: true }] };
  const ref = attachHtmlRender(sidecars, "m", [], input);
  const copies = join(sidecars, `html-render-${ref.id}.data`);
  const read = (name: string) => { const path = htmlDataPath(sidecars, "m", ref.id, name); return path && readFileSync(path, "utf8"); };
  expect(readdirSync(copies)).toEqual(["1"]);
  writeFileSync(live, "after");
  writeFileSync(kept, "after");
  expect([read("live.log"), read("kept.log")]).toEqual(["after", "before"]);
  // A retry of the same attachment takes no new copy; other files under the same requestId are refused.
  attachHtmlRender(sidecars, "m", [ref], input);
  expect(read("kept.log")).toBe("before");
  expect(() => attachHtmlRender(sidecars, "m", [ref], { ...input, data: [{ file: live }, { file: kept }] })).toThrow(/Reuse requestId/);
  rmSync(live);
  rmSync(kept);
  expect([read("live.log"), read("kept.log")]).toEqual([null, "before"]);
  // The original became a link to a protected file after it was attached.
  symlinkSync(put(dir, ".env", "SECRET=1"), live);
  expect(read("live.log")).toBeNull();
  expect(read("nope")).toBeNull();
  expect(htmlDataPath(sidecars, "other", ref.id, "kept.log")).toBeNull();
  expect(htmlDataPath(sidecars, "m", "../x", "kept.log")).toBeNull();
});

it("attaches nothing when a file a preview read is gone by the time of html_render", () => {
  const sidecars = folder(), dir = folder(), drafts = new HtmlDrafts();
  const data = [{ file: put(dir, "d.log", "x"), copy: true }];
  const document = renderDocument({ html: page, data });
  const code = drafts.keep({ html: page, data }, { document, contentHeight: 90, pageErrors: [] })!;
  drafts.preview("m", { html: page, data }, drafts.start(), { document, contentHeight: 90, pageErrors: [] });
  const draft = drafts.view()[0]!;
  expect(htmlDraftDataPath(drafts.data(draft.id)!, "d.log")).toBe(realpathSync(data[0]!.file));
  rmSync(data[0]!.file);
  expect(htmlDraftDataPath(drafts.data(draft.id)!, "d.log")).toBeNull();
  expect(() => attachHtmlRender(sidecars, "m", [], { requestId: "r", title: "T", preview: code }, undefined, { preview: c => drafts.kept(c) }))
    .toThrow(/d\.log.*ENOENT/);
  expect(readdirSync(sidecars)).toEqual([]);
});

it("asks for a data file by the card's ids in a query on the chat's one allowed path", () => {
  const url = new URL(htmlDataUrl("b", "m/1", "a".repeat(64), ".."), "botling-chat://chat/chat.html");
  expect(url.pathname).toBe("/html-data");
  expect(htmlDataTarget(url)).toEqual({ botId: "b", messageId: "m/1", renderId: "a".repeat(64), name: ".." });
  expect(htmlDataTarget(new URL("botling-chat://chat/html-data?bot=b"))).toBeNull();
  expect(htmlDataTarget(new URL("botling-chat://chat/x?bot=b&message=m&render=r&name=n"))).toBeNull();
  expect(CHAT_CSP).toContain("connect-src botling-chat://chat/html-data;");
  const command = { type: "chat.htmlData", botId: "b", messageId: "m", renderId: "a".repeat(64), name: "d.log" };
  expect(Command.safeParse(command).success).toBe(true);
  for (const bad of [{ name: "a/b" }, { renderId: "x" }, { path: "/etc/passwd" }]) expect(Command.safeParse({ ...command, ...bad }).success).toBe(false);
});

it("fetches a card's data file as a Blob and nothing when the chat origin refuses it", async () => {
  installHtmlRenderTransport();
  const data = vi.mocked(setHtmlRenderCard).mock.calls.at(-1)![3]!;
  const blob = new Blob(["x"]);
  const fetch = vi.fn().mockResolvedValueOnce({ ok: true, blob: async () => blob }).mockResolvedValueOnce({ ok: false });
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(data("b", "m", "r", "d.log")).resolves.toBe(blob);
    await expect(data("b", "m", "r", "d.log")).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledWith("html-data?bot=b&message=m&render=r&name=d.log");
  } finally { vi.unstubAllGlobals(); }
});

it("gives the preview the real files by name", async () => {
  const dir = folder();
  symlinkSync(put(dir, "real.log", "x"), join(dir, "link.log"));
  await previewChatHtml({ html: page, data: [{ file: join(dir, "link.log"), name: "n" }] }, "dark", () => true);
  expect(vi.mocked(captureHtmlPreview).mock.calls.at(-1)![5]).toEqual([{ name: "n", path: realpathSync(join(dir, "real.log")) }]);
});

it("accepts a page of exactly 2 MiB whatever its data, and refuses one byte more naming every part", () => {
  const dir = folder(), data = [{ file: put(dir, "d.log", "a".repeat(3 * 1024 * 1024)) }];
  const project = folder(), workspace = { project, artifacts: join(project, "artifacts") };
  const size = (bytes: number) => {
    const file = put(project, "p.html", "<p>" + "y".repeat(bytes) + "</p>");
    return renderDocument({ file, data }, workspace);
  };
  const room = CHAT_HTML_DOCUMENT_LIMIT - Buffer.byteLength(size(1)) + 1;
  expect(Buffer.byteLength(size(room))).toBe(CHAT_HTML_DOCUMENT_LIMIT);
  expect(() => size(room + 1)).toThrow(/at most 2 MiB.*html file [\d.]+ KiB.*total \d+ KiB/);
  expect(() => renderDocument("x".repeat(HTML_INPUT_LIMIT + 1))).toThrow(/48 KiB/);
});

it("draws one saved page with different data as different cards", () => {
  const project = folder(), workspace = { project, artifacts: join(project, "artifacts") };
  const file = put(project, "template.html", "<div id=o></div>");
  const sidecars = folder(), drafts = new HtmlDrafts();
  const documents = ["one", "two"].map((name, i) => {
    const data = [{ file: put(project, `${name}.json`, JSON.stringify({ name })), name: "data.json" }];
    const document = renderDocument({ file, data }, workspace);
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
function transport(answer: (part: number | undefined) => { html: string | null; split?: unknown; retry?: true }) {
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
      older: async () => { throw new Error("not asked without `before`"); },
      htmlRender: async () => ({ tooLarge: true as const }),
    },
    sees: async () => true, paired: () => true,
  };
  await expect(renderGet(host, "b", id)).resolves.toMatchObject({ ok: false, error: { code: "too_large" } });
});

it("tells the phone that a card with data files can only be seen on the computer", async () => {
  const read = (html: string) => DaemonLink.prototype.htmlRender.call(
    { read: async () => ({ html: Buffer.from(html).toString("base64") }) } as never, "b", "m", "r");
  const data = [{ file: put(folder(), "d.log", "x") }];
  await expect(read(renderDocument({ html: page, data }))).resolves.toEqual({ tooLarge: true });
  await expect(read(renderDocument(page))).resolves.toBe(renderDocument(page));
});

it("leaves no copy behind when a later file cannot be copied", () => {
  const sidecars = folder(), dir = folder(), id = "b".repeat(64);
  const data = [{ name: "a", file: put(dir, "a", "x"), copy: true as const }, { name: "gone", file: join(dir, "gone"), copy: true as const }];
  expect(() => writeHtmlRender(sidecars, id, { messageId: "m", html: page, data })).toThrow(/gone.*ENOENT/);
  expect(readdirSync(sidecars)).toEqual([]);
});

it("has a whole copy once the copies an attachment left are made, and reads a sidecar with later fields", async () => {
  const sidecars = folder(), dir = folder(), copying: Array<() => Promise<void>> = [];
  const file = put(dir, "d.log", "whole");
  const ref = attachHtmlRender(sidecars, "m", [], { requestId: "r", title: "T", html: page, data: [{ file, copy: true }] }, undefined, { copying });
  for (const copy of copying) await copy();
  writeFileSync(file, "changed");
  expect(readFileSync(htmlDataPath(sidecars, "m", ref.id, "d.log")!, "utf8")).toBe("whole");
  const sidecar = join(sidecars, `html-render-${ref.id}.json`);
  const saved = JSON.parse(readFileSync(sidecar, "utf8")) as { data: object[] };
  writeFileSync(sidecar, JSON.stringify({ ...saved, later: 1, data: saved.data.map(each => ({ ...each, later: 2 })) }));
  expect(htmlDataPath(sidecars, "m", ref.id, "d.log")).not.toBeNull();
});

it("shows a draft again when its data file changed and its page did not", () => {
  const dir = folder(), drafts = new HtmlDrafts(), file = put(dir, "d.log", "one");
  const source = { html: page, data: [{ file }] };
  const shot = { document: renderDocument(source), contentHeight: 90, pageErrors: [] };
  expect(drafts.preview("m", source, drafts.start(), shot)).toBe(true);
  const first = drafts.view()[0]!.id;
  expect(drafts.preview("m", source, drafts.start(), shot)).toBe(false);
  writeFileSync(file, "two, longer");
  expect(drafts.preview("m", source, drafts.start(), shot)).toBe(true);
  expect(drafts.view()).toEqual([expect.objectContaining({ id: expect.not.stringContaining(first) })]);
});

it("takes a data answer only from the card, not from another window", async () => {
  const dir = folder();
  const dom = new JSDOM(renderDocument({ html: page, data: [{ file: put(dir, "d", "x"), name: "d" }] }), {
    runScripts: "dangerously",
    beforeParse(window: any) { Object.assign(window, { Blob, TextDecoder }); window.postMessage = () => {}; },
  });
  const window = dom.window as any;
  const read = (window.botling as Botling).text("d");
  const answer = (source: unknown, content: string) => window.dispatchEvent(new window.MessageEvent("message", {
    source, data: { type: "botling-data", id: 1, blob: new Blob([content]) },
  }));
  answer(null, "stranger");
  answer(window, "card");
  await expect(read).resolves.toBe("card");
});

it("refuses a split or a document past 2 MiB", () => {
  const sha256 = "a".repeat(64);
  const split = (bytes: number) => ({ bytes, parts: Math.ceil(bytes / HTML_PART_BYTES), sha256 });
  expect(isHtmlSplit(split(CHAT_HTML_DOCUMENT_LIMIT))).toBe(true);
  expect(isHtmlSplit(split(CHAT_HTML_DOCUMENT_LIMIT + 1))).toBe(false);
  // The editor's wire takes the same splits and no other.
  const carried = (value: unknown) => editorMessageAllowed("down", { botling: "htmlRender", id: randomUUID(), html: null, split: value });
  expect(carried(split(CHAT_HTML_DOCUMENT_LIMIT))).toBe(true);
  expect(carried(split(CHAT_HTML_DOCUMENT_LIMIT + 1))).toBe(false);
  expect(carried({ parts: 1 })).toBe(false);
  const at = (bytes: number) => offlineDocument(Buffer.from(stored(bytes), "base64"));
  expect(at(CHAT_HTML_DOCUMENT_LIMIT)).not.toBeNull();
  expect(at(CHAT_HTML_DOCUMENT_LIMIT + 1)).toBeNull();
});

it("tells the phone a document the server gives in parts is too large, without fetching it", async () => {
  const split = { parts: 2, bytes: HTML_PART_BYTES + 1, sha256: "a".repeat(64) };
  await expect(DaemonLink.prototype.htmlRender.call({ read: async () => ({ html: null, split }) } as never, "b", "m", "r"))
    .resolves.toEqual({ tooLarge: true });
});

it("asks again for what failed for now, and not for what is not there", async () => {
  expect(["core_unavailable", "internal", "cancelled", undefined].map(isPassingError)).toEqual([true, true, true, true]);
  expect(["not_found", "forbidden", "bad_request", "conflict"].map(isPassingError)).toEqual([false, false, false, false]);
  installHtmlRenderTransport();
  const data = vi.mocked(setHtmlRenderCard).mock.calls.at(-1)![3]!;
  vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({ ok: false, status: 503 }));
  try {
    for (let i = 0; i < 2; i++) await expect(data("b", "m", "r", "d.log")).rejects.toBeInstanceOf(TransientRead);
  } finally { vi.unstubAllGlobals(); }
  // The shell's own word that its request failed for now, against a plain "there is none".
  await expect(transport(() => ({ html: null, retry: true })).read()).rejects.toBeInstanceOf(TransientRead);
  await expect(transport(() => ({ html: null })).read()).resolves.toBeNull();
  expect(editorMessageAllowed("down", { botling: "htmlRender", id: randomUUID(), html: null, retry: true })).toBe(true);
  expect(editorMessageAllowed("down", { botling: "htmlRender", id: randomUUID(), html: null, retry: "yes" })).toBe(false);
});

it("reads a file again once the card says the data changed, and tells the page; until then it keeps what it read", async () => {
  const dir = folder();
  const files: Record<string, string> = { d: "one" };
  const { window, asked } = run(renderDocument({ html: page, data: [{ file: put(dir, "d", "x"), name: "d" }] }), files);
  const botling = window.botling as Botling & { onchange(call: () => void): void };
  const changed = vi.fn();
  botling.onchange(changed);
  await expect(botling.text("d")).resolves.toBe("one");
  files.d = "two";
  await expect(botling.text("d")).resolves.toBe("one");
  const view = window as unknown as Window & typeof globalThis;
  // Only the card says so.
  view.dispatchEvent(new view.MessageEvent("message", { source: null, data: { type: "botling-data-changed" } }));
  expect(changed).not.toHaveBeenCalled();
  view.dispatchEvent(new view.MessageEvent("message", { source: view, data: { type: "botling-data-changed" } }));
  expect(changed).toHaveBeenCalledOnce();
  await expect(botling.text("d")).resolves.toBe("two");
  expect(asked).toEqual(["d", "d"]);
});
