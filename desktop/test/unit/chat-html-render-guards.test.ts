import { previewChatHtml } from "../../src/core/app-tools/html-preview";
import { firstLine, preview, streamingText, withoutRenderMarkers } from "../../src/core/bot/view-functions";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MessageView } from "../../src/contract";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_INPUT_LIMIT, offlinePolicy } from "../../src/contract/html-render";
import { attachHtmlRender, HtmlRenderArgs, readHtmlRender } from "../../src/core/app-tools/html-render";
import { Bot } from "../../src/core/bot";
import type { ToolCaller } from "../../src/core/bot-tools";
import type { BotContext } from "../../src/core/bot/context";
import { BotHead } from "../../src/core/bot/head";
import type { AgentHead, BotOptions, Turn } from "../../src/core/bot/types";
import { ProcessLedger } from "../../src/core/process/ledger";
import { newId, toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { mainProfile } from "../../src/core/store/workspace";
import { commandScope } from "../../src/protocol/scopes";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: {
    runScripts: "dangerously";
    beforeParse(window: Window & typeof globalThis): void;
  }) => { window: Window & typeof globalThis };
};

// A volume that cannot clone, and a moment to act in while the slow copy runs.
const copying = vi.hoisted(() => ({ cannotClone: false, during: undefined as (() => void) | undefined }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const copyFileSync: typeof fs.copyFileSync = (from, to, mode) => {
    if (copying.cannotClone && mode === fs.constants.COPYFILE_FICLONE_FORCE) throw new Error("cannot clone");
    fs.copyFileSync(from, to, mode);
  };
  return { ...fs, default: { ...fs, copyFileSync }, copyFileSync };
});
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const copyFile: typeof fs.copyFile = async (from, to, mode) => {
    await fs.copyFile(from, to, mode);
    copying.during?.();
  };
  return { ...fs, default: { ...fs, copyFile }, copyFile };
});
vi.mock("../../src/core/app-tools/html-preview", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/core/app-tools/html-preview")>(),
  previewChatHtml: vi.fn(),
}));

const args = { requestId: "chart", title: "Counts", html: "<svg><text>First chart</text></svg>" };
const dirs: string[] = [];

function folder() {
  const dir = tempDir("chat-html-render-guard");
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const documentPath = (dir: string, id: string) => join(dir, `html-render-${id}.json`);
const markup = (html: string | null) => html === null ? null : Buffer.from(html, "base64").toString("utf8");

it.each(["worker", "read-only", "closed", "different head", "tidy", "active"] as const)(
  "checks HTML attachment authorization for a %s turn",
  async condition => {
    const directory = folder();
    const head = fake<AgentHead>({ running: true });
    const record: ChatRecord = { id: newId(), date: toSwiftDate(), role: "bot", text: "" };
    const turn = fake<Turn>({
      head: condition === "different head" ? fake<AgentHead>({ running: true }) : head,
      open: condition !== "closed", origin: condition === "tidy" ? "tidy" : "user", messageId: record.id, record,
    });
    const changed = vi.fn();
    const host = fake<Bot>({ readOnly: condition === "read-only", shuttingDown: false, turn, changed });
    const owner = fake<Bot>({ store: fake<Bot["store"]>({ directory }) });
    const subject = new BotHead(host, fake<BotContext>({ owner, options: fake<BotOptions>({}) }));
    subject.attach(head);
    const caller: ToolCaller = condition === "worker" ? "worker" : "coordinator";
    const outcome = subject["botTool"](head, "html_render", args, caller);
    if (condition === "active") {
      const ref = await outcome;
      expect(ref).toMatchObject({ id: expect.stringMatching(/^[a-f0-9]{64}$/), title: args.title });
      expect(record.htmlRenders).toEqual([{ id: record.htmlRenders?.[0]?.id, title: args.title }]);
      expect(ref).toMatchObject({ message: expect.stringContaining(`<render id="${record.htmlRenders?.[0]?.id}"/>`) });
      expect(changed).toHaveBeenCalledOnce();
    } else {
      await expect(outcome).rejects.toThrow("HTML attachments require the current coordinator reply.");
      expect(record.htmlRenders).toBeUndefined();
      expect(changed).not.toHaveBeenCalled();
      expect(readdirSync(directory)).toEqual([]);
    }
  },
);

it("refuses a chart whose turn is replaced while html-render.ts loads (CS-02)", async () => {
  const directory = folder();
  const head = fake<AgentHead>({ running: true });
  const turnFor = (record: ChatRecord) => fake<Turn>({ head, open: true, origin: "user", messageId: record.id, record });
  const first: ChatRecord = { id: newId(), date: toSwiftDate(), role: "bot", text: "" };
  const next: ChatRecord = { id: newId(), date: toSwiftDate(), role: "bot", text: "" };
  const changed = vi.fn();
  const host = fake<Bot>({ readOnly: false, shuttingDown: false, turn: turnFor(first), changed });
  const owner = fake<Bot>({ store: fake<Bot["store"]>({ directory }) });
  const subject = new BotHead(host, fake<BotContext>({ owner, options: fake<BotOptions>({}) }));
  subject.attach(head);
  const outcome = subject["botTool"](head, "html_render", args, "coordinator");
  // The call from the first turn is now waiting on the module import; the next turn starts on the same head.
  host.turn = turnFor(next);
  await expect(outcome).rejects.toThrow("HTML attachments require the current coordinator reply.");
  expect(first.htmlRenders).toBeUndefined();
  expect(next.htmlRenders).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
  expect(readdirSync(directory)).toEqual([]);
});

it.each([true, false])("attaches after a slow data copy only if the reply is still open (ended: %s), and leaves no files if not (CS-02)", async ended => {
  const directory = folder(), file = join(folder(), "d.log");
  writeFileSync(file, "x");
  const head = fake<AgentHead>({ running: true });
  const record: ChatRecord = { id: newId(), date: toSwiftDate(), role: "bot", text: "" };
  const turn = fake<Turn>({ head, open: true, origin: "user", messageId: record.id, record });
  const changed = vi.fn();
  const host = fake<Bot>({ readOnly: false, shuttingDown: false, turn, changed });
  const owner = fake<Bot>({ store: fake<Bot["store"]>({ directory }) });
  const subject = new BotHead(host, fake<BotContext>({ owner, options: fake<BotOptions>({}) }));
  subject.attach(head);
  const during = vi.fn(() => { if (ended) host.turn = null; });
  Object.assign(copying, { cannotClone: true, during });
  try {
    const outcome = subject["botTool"](head, "html_render", { ...args, data: [{ file, copy: true }] }, "coordinator");
    if (ended) {
      await expect(outcome).rejects.toThrow("HTML attachments require the current coordinator reply.");
      expect(record.htmlRenders).toBeUndefined();
      expect(changed).not.toHaveBeenCalled();
      expect(readdirSync(directory)).toEqual([]);
    } else {
      await outcome;
      expect(record.htmlRenders).toHaveLength(1);
      expect(readdirSync(directory)).toHaveLength(2);
    }
    expect(during).toHaveBeenCalledOnce();
  } finally { Object.assign(copying, { cannotClone: false, during: undefined }); }
});

it("leaves no attachment behind when the slow data copy itself fails", async () => {
  const directory = folder(), file = join(folder(), "d.log"), later: Array<() => Promise<void>> = [];
  writeFileSync(file, "x");
  copying.cannotClone = true;
  try {
    attachHtmlRender(directory, "reply", [], { ...args, data: [{ file, copy: true }] }, undefined, { copying: later });
    expect(later).toHaveLength(1);
    rmSync(file);
    await expect(later[0]!()).rejects.toThrow();
    expect(readdirSync(directory)).toEqual([]);
  } finally { copying.cannotClone = false; }
});

it("gives the coordinator a preview of its active turn, and hands a worker's to the bot's workers", async () => {
  const head = fake<AgentHead>({ running: true });
  const botTool = vi.fn(async () => "drawn for the worker");
  const host = fake<Bot>({ turn: fake<Turn>({ head, open: true, origin: "user" }), botTool });
  const options = fake<BotOptions>({ htmlPreviewTheme: () => "light" });
  const subject = new BotHead(host, fake<BotContext>({ options }));
  subject.attach(head);
  const input = { html: "<p>Chart</p>" };
  const capture = vi.mocked(previewChatHtml);
  // 2026-12-15: a worker previews its own cards (workers.ts workerPreview), outside the coordinator's turn; html_render stays refused (above).
  await expect(subject["botTool"](head, "html_preview", input, "worker")).resolves.toBe("drawn for the worker");
  expect(botTool).toHaveBeenCalledWith("html_preview", input, "worker");
  expect(capture).not.toHaveBeenCalled();
  capture.mockImplementationOnce(async (_input, theme, live) => {
    expect(theme).toBe("light");
    expect(live()).toBe(true);
    host.turn = fake<Turn>({ head, open: true, origin: "user" });
    expect(live()).toBe(false);
    throw new Error("Preview scope expired.");
  });
  await expect(subject["botTool"](head, "html_preview", input, "coordinator")).rejects.toThrow(/scope expired/);
});

it("holds partial placements, keeps complete ones for chat, and omits them from text summaries", () => {
  const tag = `<render id="${"a".repeat(64)}"/>`;
  expect(streamingText('Before\n<render id="aa')).toBe("Before");
  expect(streamingText(`Before\n${tag}\nAfter`)).toContain(tag);
  expect(firstLine(`${tag}\nAfter`)).toBe("After");
  expect(preview(fake<ChatRecord>({ text: `${tag}\nAfter` }))).toBe("After");
  expect(withoutRenderMarkers(`Before\n${tag}\nAfter`)).toBe("Before\n\nAfter");
});

it("keeps both documents when separate replies reuse a requestId", () => {
  const dir = folder();
  const first = attachHtmlRender(dir, "reply-one", [], args);
  const second = attachHtmlRender(dir, "reply-two", [], { ...args, html: "<p>Second chart</p>" });

  expect(first.id).not.toBe(second.id);
  expect(markup(readHtmlRender(dir, "reply-one", first.id))).toContain("First chart");
  expect(markup(readHtmlRender(dir, "reply-two", second.id))).toContain("Second chart");
  expect(readHtmlRender(dir, "reply-two", first.id)).toBeNull();
});

it("names an unknown argument instead of blaming the source rule; strict schema kept", () => {
  const dir = folder();
  expect(() => attachHtmlRender(dir, "reply", [], { ...args, width: 780 })).toThrow(
    "unknown argument(s): width; html_render takes only requestId, title, height, preview (a code from html_preview), html (inline HTML) or file (absolute local path), exactly one, and data ([{file, name}]).");
  expect(() => attachHtmlRender(dir, "reply", [], { ...args, html: undefined })).toThrow(/^html_render requires a valid requestId, title, and exactly one of preview/);
  expect(() => attachHtmlRender(dir, "reply", [], { ...args, file: "/tmp/x.html" })).toThrow(/^html_render requires a valid requestId/);
});

it("clamps reserved height and keeps the initial height on retries", () => {
  const dir = folder();
  for (const height of [100.5, "280"]) {
    expect(() => attachHtmlRender(dir, "reply", [], { ...args, height })).toThrow(/integer in CSS pixels/);
  }
  expect(readdirSync(dir)).toEqual([]);
  const short = attachHtmlRender(dir, "short", [], { ...args, height: 48 });
  expect(short.height).toBe(80);
  expect(attachHtmlRender(dir, "short", [short], { ...args, height: 80 })).toBe(short);
  expect(attachHtmlRender(dir, "tall", [], { ...args, height: 2100 }).height).toBe(2000);
  const ref = attachHtmlRender(dir, "reply", [], { ...args, height: 280 });
  expect(ref.height).toBe(280);
  expect(attachHtmlRender(dir, "reply", [ref], { ...args, height: 280 })).toBe(ref);
  expect(() => attachHtmlRender(dir, "reply", [ref], { ...args, height: 281 })).toThrow(/Reuse requestId/);
});

it("refuses a document when serialization grows it past the cap, and takes schema-maximal inline input", () => {
  const dir = folder();
  const html = "<p>" + "&".repeat(HTML_INPUT_LIMIT - 7) + "</p>";
  const input = { ...args, html };
  expect(html).toHaveLength(HTML_INPUT_LIMIT);
  expect(HtmlRenderArgs.safeParse(input).success).toBe(true);
  const file = join(dir, "grows.html");
  writeFileSync(file, "<p>" + "&".repeat(CHAT_HTML_DOCUMENT_LIMIT / 4) + "</p>");
  const out = folder();
  expect(() => attachHtmlRender(out, "reply", [], { ...args, html: undefined, file }, { project: dir, artifacts: join(dir, "artifacts") }))
    .toThrow(/at most 2 MiB.*html file 512 KiB.*total 2\d{3} KiB/);
  expect(readdirSync(out)).toEqual([]);
  expect(attachHtmlRender(out, "reply", [], input).title).toBe(args.title);
});

it("rejects the ninth attachment and leaves the eight accepted ones readable", () => {
  const dir = folder();
  const refs: ReturnType<typeof attachHtmlRender>[] = [];
  for (let i = 0; i < 8; i += 1) {
    refs.push(attachHtmlRender(dir, "reply", refs, { ...args, requestId: `chart-${i}` }));
  }
  expect(() => attachHtmlRender(dir, "reply", refs, args)).toThrow(/already has eight HTML attachments/);
  expect(readdirSync(dir)).toHaveLength(8);
  for (const ref of refs) expect(markup(readHtmlRender(dir, "reply", ref.id))).toContain("First chart");
});

it("refuses otherwise-valid persisted markup above the chat document cap", () => {
  const dir = folder();
  const ref = attachHtmlRender(dir, "reply", [], args);
  const path = documentPath(dir, ref.id);
  const saved = JSON.parse(readFileSync(path, "utf8")) as { messageId: string; html: string };
  const fill = " ".repeat(CHAT_HTML_DOCUMENT_LIMIT - Buffer.byteLength(saved.html));
  saved.html = saved.html.replace("</body>", fill + "</body>");
  writeFileSync(path, JSON.stringify(saved));
  expect(readHtmlRender(dir, "reply", ref.id)).not.toBeNull();
  saved.html = saved.html.replace("</body>", " </body>");
  writeFileSync(path, JSON.stringify(saved));
  expect(readHtmlRender(dir, "reply", ref.id)).toBeNull();
});

it("discards author navigation elements, embedded documents and link attributes", () => {
  const dir = folder();
  const html = '<meta http-equiv="refresh" content="0"><link rel="stylesheet" href="data:text/css,body{}">'
    + '<iframe></iframe><object></object><embed><a ping="/ping" download target="_blank" autofocus>Keep</a>';
  const ref = attachHtmlRender(dir, "reply", [], { ...args, html });
  const generated = markup(readHtmlRender(dir, "reply", ref.id));
  expect(generated).toContain("<a>Keep</a>");
  expect(generated).not.toMatch(/<meta\b[^>]*refresh|<(?:link|iframe|object|embed)\b|\s(?:ping|download|target|autofocus)(?:[\s=>])/i);
});

it("rejects a CSP directive outside the offline allowlist", () => {
  expect(offlinePolicy("default-src 'none'; report-uri 'none'")).toBe(false);
});

it("keeps attachment reads available at read scope", () => {
  expect(commandScope({ type: "chat.htmlRender", botId: randomUUID(), messageId: randomUUID(), renderId: "a".repeat(64) })).toBe("read");
});

it("refuses a symlink substituted for the bot's storage directory", () => {
  const dir = folder();
  const ref = attachHtmlRender(dir, "reply", [], args);
  const link = join(folder(), "outside");
  symlinkSync(dir, link, "dir");
  expect(readHtmlRender(link, "reply", ref.id)).toBeNull();
  expect(() => attachHtmlRender(link, "reply", [], args)).toThrow(/storage is unavailable/);
  expect(markup(readHtmlRender(dir, "reply", ref.id))).toContain("First chart");
});

it.each(["directory", "FIFO"])("refuses a %s posing as a render document", kind => {
  const dir = folder();
  const ref = attachHtmlRender(dir, "reply", [], args);
  const path = documentPath(dir, ref.id);
  rmSync(path);
  if (kind === "directory") mkdirSync(path);
  else execFileSync("mkfifo", [path]);
  expect(readHtmlRender(dir, "reply", ref.id)).toBeNull();
  expect(() => attachHtmlRender(dir, "reply", [], args)).toThrow(/regular state file/);
});

it("restores a snapshot even when chat.json contains corrupt attachment refs", async () => {
  const dir = folder();
  const profile = mainProfile(dir);
  mkdirSync(profile.storeDir, { recursive: true });
  const id = newId();
  const valid = { id: "a".repeat(64), title: "Keep" };
  writeFileSync(join(profile.storeDir, "chat.json"), JSON.stringify([{
    id, date: toSwiftDate(), role: "bot", text: "Still here",
    htmlRenders: [null, { id: "../escape", title: "Invalid" }, valid, { id: valid.id, title: 7 }],
  }]));
  const bot = new Bot({
    profile, deferStartup: true, ledger: new ProcessLedger(join(dir, "ledger.json")),
    headConfig() { throw new Error("No CLI needed for reading chat"); },
    prompts() { throw new Error("No prompt needed for reading chat"); },
    emit() {}, log() {}, approvalTimeoutMs: 100, idleMs: 100, interruptGraceMs: 10,
  });
  try {
    const reply = bot.snapshot().messages.find(message => message.id === id);
    expect(reply).toMatchObject({ text: "Still here", htmlRenders: [valid] });
    expect(MessageView.safeParse(reply).success).toBe(true);
  } finally { await bot.shutdown({ tidy: false }); }
});

it("puts the theme after the offline policy and before author CSS", () => {
  const dir = folder();
  const authored = '<style>:root{--c1:rebeccapurple}</style>';
  const ref = attachHtmlRender(dir, "reply", [], { ...args, html: '<head>' + authored + '</head><p>Chart</p>' });
  const html = markup(readHtmlRender(dir, "reply", ref.id))!;
  const policy = html.indexOf('http-equiv="Content-Security-Policy"');
  const defaults = html.indexOf('--c1:');
  expect(policy).toBeGreaterThan(0);
  expect(defaults).toBeGreaterThan(policy);
  expect(defaults).toBeLessThan(html.indexOf(authored));
  expect(html).toContain("@media (prefers-color-scheme: dark)");
});

// Run the script from a stored attachment. jsdom has no layout, so drive viewport
// acknowledgement and box measurements explicitly to make the race deterministic.
async function embeddedHeight(html: string) {
  const dir = folder();
  const ref = attachHtmlRender(dir, "reply", [], { ...args, html: '<style>html{padding-bottom:0px}</style>' + html });
  const document = markup(readHtmlRender(dir, "reply", ref.id));
  if (document === null) throw new Error("missing attachment");

  const reported: number[] = [];
  const observers: MutationObserver[] = [];
  let animationHeight = 0;
  let animating = false;
  const dom = new JSDOM(document, {
    runScripts: "dangerously",
    beforeParse(window) {
      window.innerHeight = 0;
      Object.assign(window, {
        ResizeObserver: class { observe() {} },
        MutationObserver: class extends window.MutationObserver {
          constructor(callback: MutationCallback) {
            super(callback);
            observers.push(this);
          }
        },
        postMessage(message: { type: string; height: number }) {
          if (message.type === "botling-html-height") reported.push(message.height);
        },
      });
      Object.assign(window.document, { getAnimations: () => animating ? [{ playState: "running" }] : [] });
      Object.defineProperty(window.HTMLElement.prototype, "scrollHeight", {
        get(this: HTMLElement) {
          if (this.tagName === "HTML") return 0;
          if (this.style.minHeight === "110vh") return Math.max(300, Math.ceil(window.innerHeight * 1.1));
          return animationHeight || parseFloat(this.style.height) || 20 + 40 * this.querySelectorAll("[data-row]").length;
        },
      });
      window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        return new window.DOMRect(0, 0, window.innerWidth, this.scrollHeight);
      };
    },
  });
  const { window } = dom;
  await new Promise<void>(done => window.addEventListener("load", () => done(), { once: true }));
  const acknowledge = (height: number) => {
    window.innerHeight = height;
    window.dispatchEvent(new window.Event("resize"));
  };
  const animate = (height: number, running: boolean) => {
    animationHeight = height;
    animating = running;
  };
  const close = () => {
    // jsdom clears the body during window.close(), which itself queues a mutation.
    observers.forEach(observer => observer.disconnect());
    window.close();
  };
  return { window, reported, acknowledge, animate, close };
}

it("reports an author drawing while the parent applies the first height", async () => {
  const { reported, acknowledge, close } = await embeddedHeight(
    '<p>Title</p><script>addEventListener("resize", () => { document.body.style.height = "320px" }, { once: true })</script>',
  );
  try {
    expect(reported).toEqual([20]);
    acknowledge(20);
    acknowledge(320);
    expect(reported).toEqual([20, 320]);
  } finally {
    close();
  }
});

it("stops multiplicative viewport feedback with fixed chart content", async () => {
  const { reported, acknowledge, close } = await embeddedHeight('<body style="min-height:110vh"><p>Chart</p></body>');
  try {
    for (let i = 0; i < 4; i++) acknowledge(reported.at(-1)!);
    expect(reported[0]).toBe(300);
    // The initial document load may permit one measurement before dirtiness is consumed.
    expect(reported.at(-1)).toBeLessThanOrEqual(330);
  } finally {
    close();
  }
});

it("reports all equal increments when a chart appends rows", async () => {
  const { window, reported, acknowledge, close } = await embeddedHeight("<p>Title</p>");
  try {
    for (let i = 0; i < 6; i++) {
      const row = window.document.createElement("div");
      row.setAttribute("data-row", "");
      window.document.body.append(row);
      acknowledge(reported.at(-1)!);
    }
    expect(reported).toEqual([20, 60, 100, 140, 180, 220, 260]);
  } finally {
    close();
  }
});

it("reports the cap measurement, then bounds feedback when the viewport keeps rewriting the DOM", async () => {
  const { window, reported, acknowledge, close } = await embeddedHeight('<body style="min-height:110vh"><p>Chart</p></body>');
  try {
    for (let i = 0; i < 28; i++) {
      window.document.body.dataset.resize = String(i);
      acknowledge(reported.at(-1)!);
    }
    expect(reported).toHaveLength(26);
    expect(reported.at(-1)).toBe(Math.ceil(reported.at(-2)! * 1.1));

    window.document.body.style.minHeight = "";
    window.document.body.style.height = "450px";
    await Promise.resolve();
    expect(reported.at(-1)).toBe(450);
  } finally {
    close();
  }
});

it("reports animated growth through the final frame without a DOM mutation", async () => {
  const { reported, acknowledge, animate, close } = await embeddedHeight("<p>Chart</p>");
  try {
    for (const height of [60, 100, 140]) {
      animate(height, true);
      acknowledge(reported.at(-1)!);
    }
    animate(180, false);
    acknowledge(reported.at(-1)!);
    expect(reported).toEqual([20, 60, 100, 140, 180]);
  } finally {
    close();
  }
});

it("reports rows appended without waiting for a resize or paint callback", async () => {
  const { window, reported, close } = await embeddedHeight("<p>Title</p>");
  try {
    const row = window.document.createElement("div");
    row.setAttribute("data-row", "");
    window.document.body.append(row);
    await Promise.resolve();
    expect(reported).toEqual([20, 60]);
  } finally {
    close();
  }
});

it("measures a resource when it loads without a resize or DOM mutation", async () => {
  const { window, reported, animate, close } = await embeddedHeight("<img alt='Chart'>");
  try {
    animate(100, false);
    window.document.querySelector("img")!.dispatchEvent(new window.Event("load"));
    expect(reported).toEqual([20, 100]);
  } finally {
    close();
  }
});

it("reports CSS radio tab changes even when resize callbacks are deferred", async () => {
  const { window, reported, close } = await embeddedHeight(
    '<input type="radio" name="tabs" id="short" checked><input type="radio" name="tabs" id="tall">' +
    '<label for="short">Short</label><label for="tall">Tall</label>',
  );
  try {
    const { document } = window;
    Object.defineProperty(document.body, "scrollHeight", {
      get: () => document.querySelector("#tall:checked") ? 520 : 120,
    });
    for (const id of ["tall", "short"]) document.querySelector<HTMLLabelElement>(`label[for="${id}"]`)!.click();
    expect(reported).toEqual([20, 520, 120]);
  } finally { close(); }
});
