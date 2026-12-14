import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { constants, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_INPUT_LIMIT, HtmlRenderRef, offlineDocument } from "../../src/contract/html-render";
import { attachHtmlRender, readHtmlRender, renderDocument } from "../../src/core/app-tools/html-render";
import { previewChatHtml } from "../../src/core/app-tools/html-preview";
import { captureHtmlPreview } from "../../src/core/app-tools/html-preview-browser";
import type { Bot } from "../../src/core/bot";
import { BotContext } from "../../src/core/bot/context";
import { BotHead } from "../../src/core/bot/head";
import type { AgentHead, BotOptions, Turn } from "../../src/core/bot/types";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

vi.mock("../../src/core/app-tools/html-preview-browser", () => ({ captureHtmlPreview: vi.fn() }));

const io = vi.hoisted(() => ({ swap: undefined as ((path: unknown, flags: unknown) => void) | undefined }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync(...args: Parameters<typeof fs.openSync>) {
      io.swap?.(args[0], args[1]);
      return fs.openSync(...args);
    },
  };
});

const dirs: string[] = [];
function folder() {
  const dir = tempDir("chat-html-file");
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  io.swap = undefined;
  vi.clearAllMocks();
});

function coordinator(root: string, directory = folder(), worktree?: string) {
  const head = fake<AgentHead>({ running: true });
  const turn = fake<Turn>({ head, open: true, origin: "user", messageId: "reply", record: fake<NonNullable<Turn["record"]>>({}) });
  const options = fake<BotOptions>({
    profile: fake<BotOptions["profile"]>({ folder: root, memoryPath: ".bot/memory.md" }),
    worktree: () => worktree ? { cwd: worktree, addDirs: [] } : null,
  });
  const owner = fake<Bot>({ options, store: fake<Bot["store"]>({ directory }) });
  const host = fake<Bot>({ turn, options, owner, changed: vi.fn() });
  const subject = new BotHead(host, new BotContext(host));
  subject.attach(head);
  vi.mocked(captureHtmlPreview).mockResolvedValue({ contentHeight: 90, screenshotHeight: 90, png: Buffer.alloc(1) });
  return {
    preview: (args: Record<string, unknown>) => subject["botTool"](head, "html_preview", args, "coordinator"),
    render: (args: Record<string, unknown>) => subject["botTool"](head, "html_render",
      { title: "Local", requestId: "chart", height: 1, ...args }, "coordinator"),
  };
}

it("previews an absolute HTML file from the calling bot's folder", async () => {
  const root = folder();
  const file = join(root, "chart.html");
  writeFileSync(file, "<p>From disk</p>");
  await coordinator(root).preview({ file });
  expect(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]).toBe(renderDocument("<p>From disk</p>"));
});

it("embeds relative styles, scripts and images identically for preview and durable offline chat", async () => {
  const root = folder(), directory = folder();
  const file = join(root, "chart.htm");
  mkdirSync(join(root, "css"));
  writeFileSync(file, '<link rel="stylesheet" href="css/theme.css?v=1"><script defer src="./draw.js"></script>'
    + '<p id="plot"></p><img src="bar%20one.svg">');
  writeFileSync(join(root, "css/theme.css"), '@import "colors.css"; #plot{background-image:url(../bar%20one.svg)}');
  writeFileSync(join(root, "css/colors.css"), "#plot{color:rgb(10, 20, 30)}");
  writeFileSync(join(root, "draw.js"), 'document.querySelector("#plot").textContent="</script> plotted";');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="8"></svg>';
  writeFileSync(join(root, "bar one.svg"), svg);
  const tools = coordinator(root, directory);
  await tools.preview({ file });
  const ref = HtmlRenderRef.strip().parse(await tools.render({ file }));
  expect(ref.height).toBe(80);
  await expect(tools.render({ file })).resolves.toMatchObject(ref);
  writeFileSync(join(root, "draw.js"), "throw 1");
  await expect(tools.render({ file })).rejects.toThrow(/Reuse requestId/);
  rmSync(root, { recursive: true });
  const html = offlineDocument(Buffer.from(readHtmlRender(directory, "reply", ref.id)!, "base64"))!;
  expect(html).toBe(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]);
  expect(html).toContain("default-src 'none'");
  expect(html).not.toContain(root);
  const image = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
  expect(html.split(image)).toHaveLength(3);
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (markup: string, options: { runScripts: "dangerously"; beforeParse(window: Window): void }) => { window: Window };
  };
  const { window } = new JSDOM(html, {
    runScripts: "dangerously",
    beforeParse(window) { Object.assign(window, { ResizeObserver: class { observe() {} } }); },
  });
  try {
    const plot = window.document.querySelector("#plot")!;
    expect(plot.textContent).toBe("</script> plotted");
    expect(window.getComputedStyle(plot).color).toBe("rgb(10, 20, 30)");
    expect(window.document.querySelector("img")?.src).toBe(image);
  } finally { window.close(); }
});

it("requires exactly one source for either tool and never reads a file without workspace authority", async () => {
  const root = folder(), file = join(root, "chart.svg");
  writeFileSync(file, "<svg/>");
  const tools = coordinator(root);
  for (const args of [{}, { file, html: "<div/>" }, { file: "" }, { file, html: null }, { url: "https://example.com" }]) {
    await expect(tools.preview(args)).rejects.toThrow(/exactly one of html .* or file/);
    await expect(tools.render(args)).rejects.toThrow(/exactly one of html .* or file/);
  }
  await expect(previewChatHtml({ file }, "light", () => true)).rejects.toThrow(/unavailable/);
  expect(() => attachHtmlRender(root, "reply", [], { file, title: "x", requestId: "x" })).toThrow(/unavailable/);
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("limits worktree sessions to that tree and this bot's own project artifacts", async () => {
  const project = folder(), tree = folder();
  const tools = coordinator(project, folder(), tree);
  const artifacts = join(project, ".bot/artifacts");
  mkdirSync(artifacts, { recursive: true });
  for (const dir of [project, tree, artifacts, join(project, ".bot")]) writeFileSync(join(dir, "plot.svg"), "<svg/>");
  for (const dir of [tree, artifacts]) await tools.preview({ file: join(dir, "plot.svg") });
  for (const dir of [project, join(project, ".bot")]) {
    await expect(tools.preview({ file: join(dir, "plot.svg") })).rejects.toThrow(/unavailable/);
  }
  expect(captureHtmlPreview).toHaveBeenCalledTimes(2);
});

it("refuses non-local inputs, traversal, hidden paths, links, directories and FIFOs before capture or storage", async () => {
  const root = folder(), outside = folder();
  const tools = coordinator(root, outside);
  const other = join(outside, "secret.html");
  writeFileSync(other, "<b>Secret</b>");
  symlinkSync(other, join(root, "alias.html"));
  symlinkSync(outside, join(root, "linked"));
  linkSync(other, join(root, "hard.html"));
  mkdirSync(join(root, "dir.html"));
  execFileSync("mkfifo", [join(root, "fifo.html")]);
  for (const name of ["wrong.txt", ".env.html", "real.html"]) writeFileSync(join(root, name), "<p>Hi</p>");
  for (const file of ["real.html", "file://" + other, "https://example.com/x.html", other, root + "/dir.html/../real.html",
    ...["wrong.txt", ".env.html", "alias.html", "linked/secret.html", "hard.html", "dir.html", "fifo.html", "missing.html"].map(name => join(root, name))]) {
    await expect(tools.preview({ file })).rejects.toThrow(/absolute|unavailable/);
    await expect(tools.render({ file })).rejects.toThrow(/absolute|unavailable/);
  }
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("applies containment and file type checks to each asset, including nested CSS URLs", async () => {
  const project = folder(), root = join(project, "pages"), outside = folder(), file = join(root, "chart.html");
  mkdirSync(root);
  writeFileSync(join(project, "private.png"), "private");
  const tools = coordinator(project);
  writeFileSync(join(outside, "private.js"), "alert(1)");
  symlinkSync(outside, join(root, "linked"));
  writeFileSync(join(root, "bad.css"), "div{background:url(../private.png)}");
  writeFileSync(join(root, "wrong.txt"), "private");
  for (const markup of ['<script src="linked/private.js"></script>', '<img src="%2e%2e/private.png">',
    '<img src="wrong.txt">', '<script src="wrong.txt"></script>', '<link rel="stylesheet" href="wrong.txt">',
    '<link rel="stylesheet" href="bad.css">', '<img src="missing.png">']) {
    writeFileSync(file, markup);
    await expect(tools.preview({ file })).rejects.toThrow(/unavailable/);
  }
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("enforces source and snapshot limits including JSON escapes and base64 expansion", async () => {
  const root = folder(), file = join(root, "chart.html");
  const tools = coordinator(root);
  writeFileSync(file, "x".repeat(HTML_INPUT_LIMIT));
  await tools.preview({ file });
  for (const input of ["x".repeat(HTML_INPUT_LIMIT + 1), '"'.repeat(HTML_INPUT_LIMIT)]) {
    writeFileSync(file, input);
    await expect(tools.preview({ file })).rejects.toThrow(/48 KiB/);
  }
  writeFileSync(file, '<img src="large.png">');
  for (const size of [CHAT_HTML_DOCUMENT_LIMIT + 1, 100 * 1024]) {
    writeFileSync(join(root, "large.png"), Buffer.alloc(size));
    await expect(tools.preview({ file })).rejects.toThrow(/128 KiB/);
  }
  expect(captureHtmlPreview).toHaveBeenCalledTimes(1);
});

it("refuses a regular file swapped in during open and uses nonblocking, no-follow reads", async () => {
  const root = folder(), file = join(root, "chart.html");
  writeFileSync(file, "original");
  writeFileSync(join(root, "other"), "replacement");
  const tools = coordinator(root);
  let observed = 0;
  io.swap = (path, flags) => {
    if (path === file) {
      observed = Number(flags);
      renameSync(join(root, "other"), file);
    }
  };
  await expect(tools.preview({ file })).rejects.toThrow(/unavailable/);
  expect(observed & constants.O_NONBLOCK).toBeTruthy();
  expect(observed & constants.O_NOFOLLOW).toBeTruthy();
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("bounds repeated assets, CSS cycles and malformed UTF-8", async () => {
  const root = folder(), file = join(root, "chart.html");
  const tools = coordinator(root);
  writeFileSync(join(root, "a.css"), '@import "a.css";');
  writeFileSync(file, '<link rel="stylesheet" href="a.css">');
  await expect(tools.preview({ file })).rejects.toThrow(/unavailable/);
  writeFileSync(join(root, "a.png"), "x");
  writeFileSync(file, '<img src="a.png">'.repeat(257));
  await expect(tools.preview({ file })).rejects.toThrow(/256 references/);
  for (const byte of [0, 255]) {
    writeFileSync(file, Buffer.from([65, byte]));
    await expect(tools.preview({ file })).rejects.toThrow(/unavailable/);
  }
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});
