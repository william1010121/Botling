import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { constants, linkSync, mkdirSync, readSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_INPUT_LIMIT, HtmlRenderRef, offlineDocument } from "../../src/contract/html-render";
import { attachHtmlRender, readHtmlRender, renderDocument } from "../../src/core/app-tools/html-render";
import { previewChatHtml } from "../../src/core/app-tools/html-preview";
import { captureHtmlPreview } from "../../src/core/app-tools/html-preview-browser";
import type { Bot } from "../../src/core/bot";
import { BotContext } from "../../src/core/bot/context";
import { BotHead } from "../../src/core/bot/head";
import { BotWorkers } from "../../src/core/bot/workers";
import type { AgentHead, BotOptions, Turn } from "../../src/core/bot/types";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

vi.mock("../../src/core/app-tools/html-preview-browser", () => ({ captureHtmlPreview: vi.fn() }));

const io = vi.hoisted(() => ({ swap: undefined as ((path: unknown, flags: unknown) => void) | undefined }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readSync: vi.fn(fs.readSync),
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

function coordinator(root: string, directory = folder(), worktree?: string, bundledSkillsRoot?: string) {
  const head = fake<AgentHead>({ running: true });
  const turn = fake<Turn>({ head, open: true, origin: "user", messageId: "reply", record: fake<NonNullable<Turn["record"]>>({}) });
  const options = fake<BotOptions>({
    bundledSkillsRoot,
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

/** One of the bot's app-managed workers calling html_preview (workers.ts `workerPreview`), as every engine hands it to the bot. */
function worker(root: string, worktree?: string) {
  const options = fake<BotOptions>({
    htmlPreviewTheme: () => "light",
    profile: fake<BotOptions["profile"]>({ folder: root, memoryPath: ".bot/memory.md", role: "bot" }),
    worktree: () => worktree ? { cwd: worktree, addDirs: [] } : null,
  });
  const host = fake<Bot>({ options, shuttingDown: false });
  Object.assign(host, { owner: host });
  const workers = new BotWorkers(host, new BotContext(host));
  vi.mocked(captureHtmlPreview).mockResolvedValue({ contentHeight: 90, screenshotHeight: 90, png: Buffer.alloc(1) });
  return {
    preview: (args: Record<string, unknown>) => workers.botTool("html_preview", args, "worker"),
    render: (args: Record<string, unknown>) => workers.botTool("html_render", { title: "Card", requestId: "card", ...args }, "worker"),
    /** The same call made as the coordinator's: its preview is the head's own, turn-bound one (head.ts), never the worker's. */
    asCoordinator: (args: Record<string, unknown>) => workers.botTool("html_preview", args, "coordinator"),
  };
}

it("lets a worker preview its research-ticket cards under .bot/tickets, and nothing else hidden there (2026-12-15)", async () => {
  const project = folder();
  const cards = join(project, ".bot/tickets/T-07/cards");
  mkdirSync(cards, { recursive: true });
  writeFileSync(join(cards, "kpi.html"), "<p>Kept 13 GB</p>");
  for (const tree of [undefined, folder()]) {
    vi.mocked(captureHtmlPreview).mockClear();
    const tools = worker(project, tree);
    await tools.preview({ file: join(cards, "kpi.html") });
    expect(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]).toBe(renderDocument("<p>Kept 13 GB</p>"));
    expect(vi.mocked(captureHtmlPreview).mock.lastCall?.[1]).toBe("light");
  }
  const tools = worker(project);
  // The rest of .bot, a hidden folder inside the tickets and a protected name stay out of reach.
  for (const dir of [".bot", ".bot/tickets/T-07/.hidden", ".bot/tickets/T-07/credentials"]) {
    mkdirSync(join(project, dir), { recursive: true });
    writeFileSync(join(project, dir, "x.html"), "<p>private</p>");
  }
  vi.mocked(captureHtmlPreview).mockClear();
  for (const dir of [".bot", ".bot/tickets/T-07/.hidden", ".bot/tickets/T-07/credentials"]) {
    await expect(tools.preview({ file: join(project, dir, "x.html") })).rejects.toThrow(/unavailable/);
  }
  // A worker only previews: it has no reply to attach a card to.
  await expect(tools.render({ html: "<p>x</p>" })).rejects.toThrow(/Unknown app tool/);
  expect(captureHtmlPreview).not.toHaveBeenCalled();
  // The coordinator's own preview did not gain the tickets folder, and a coordinator's call never takes the worker's path.
  await expect(coordinator(project).preview({ file: join(cards, "kpi.html") })).rejects.toThrow(/unavailable/);
  await expect(tools.asCoordinator({ file: join(cards, "kpi.html") })).rejects.toThrow(/Unknown app tool/);
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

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
    await expect(tools.preview(args)).rejects.toThrow(/exactly one of html .* or file|unknown argument\(s\): url;/);
    await expect(tools.render(args)).rejects.toThrow(/exactly one of html .* or file|unknown argument\(s\): url;/);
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

it("blocks hidden directories and protected names outside this bot's own artifacts without a worktree", async () => {
  const project = folder(), tools = coordinator(project);
  for (const dir of [".bot/sub-bots/other/artifacts", ".git", "credentials-backup"]) {
    mkdirSync(join(project, dir), { recursive: true });
    const file = join(project, dir, "x.html");
    writeFileSync(file, "<p>private</p>");
    await expect(tools.preview({ file })).rejects.toThrow(/unavailable/);
  }
  const file = join(project, "Credentials.html");
  writeFileSync(file, "<p>private</p>");
  await expect(tools.render({ file })).rejects.toThrow(/unavailable/);
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("blocks hidden and protected asset names and directories even when the references resolve", async () => {
  const root = folder(), tools = coordinator(root), file = join(root, "page.html");
  for (const dir of [".bot", ".git", "credentials"]) mkdirSync(join(root, dir));
  for (const [asset, markup] of [
    [".bot/x.png", '<img src=".bot/x.png">'],
    [".env.js", '<script src=".env.js"></script>'],
    [".hidden.js", '<script src=".hidden.js"></script>'],
    [".git/x.css", '<link rel="stylesheet" href=".git/x.css">'],
    ["credentials/x.png", '<img src="credentials/x.png">'],
    ["credentials.js", '<script src="credentials.js"></script>'],
  ]) {
    writeFileSync(join(root, asset), "x");
    writeFileSync(file, markup);
    await expect(tools.preview({ file })).rejects.toThrow(/unavailable/);
  }
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it.each([
  { size: CHAT_HTML_DOCUMENT_LIMIT + 1, copies: 1, allowed: 0 },
  { size: 100 * 1024, copies: 4, allowed: 1 },
])("stops before allocating or reading beyond the asset budget ($copies × $size bytes)", async ({ size, copies, allowed }) => {
  const root = folder(), tools = coordinator(root), file = join(root, "page.html");
  writeFileSync(file, '<img src="a.png">'.repeat(copies));
  writeFileSync(join(root, "a.png"), Buffer.alloc(size));
  const alloc = vi.spyOn(Buffer, "alloc");
  try {
    await expect(tools.preview({ file })).rejects.toThrow(/128 KiB/);
    // The bounded reader reserves one extra byte for growth and reads through EOF.
    expect(alloc.mock.calls.filter(([length]) => length === size + 1)).toHaveLength(allowed);
    const buffers = vi.mocked(readSync).mock.calls.map(([, buffer]) => buffer).filter(buffer => buffer.byteLength === size + 1);
    expect(new Set(buffers).size).toBe(allowed);
  } finally { alloc.mockRestore(); }
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("rejects a symlinked project root even if it points to an otherwise readable directory", async () => {
  const link = join(folder(), "project"), real = folder();
  symlinkSync(real, link);
  writeFileSync(join(real, "page.html"), "<p>x</p>");
  await expect(coordinator(link).preview({ file: join(link, "page.html") })).rejects.toThrow(/unavailable/);
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("rechecks the parent after open even when a swapped directory link leads to the same inode", async () => {
  const project = folder(), dir = join(project, "pages"), moved = join(folder(), "moved");
  const file = join(dir, "page.html"), tools = coordinator(project);
  mkdirSync(dir);
  writeFileSync(file, "<p>x</p>");
  let swapped = false;
  io.swap = path => {
    if (path !== file) return;
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    swapped = true;
  };
  await expect(tools.preview({ file })).rejects.toThrow(/unavailable/);
  expect(swapped).toBe(true);
  expect(captureHtmlPreview).not.toHaveBeenCalled();
});

it("scans an unterminated CSS string with repeated escaped quotes in bounded time", async () => {
  const root = folder(), tools = coordinator(root), file = join(root, "page.html");
  writeFileSync(file, '<link rel="stylesheet" href="a.css">');
  for (const quote of ['"', "'"]) {
    const css = (quote + "\\").repeat(55_000);
    writeFileSync(join(root, "a.css"), css);
    for (let run = 0; run < 10; run++) {
      const start = performance.now();
      await tools.preview({ file });
      expect(performance.now() - start).toBeLessThan(1000);
    }
    expect(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]).toContain(css);
  }
});

const kitLink = '<link rel="stylesheet" href="botling-kit.css">';
it.each(["html", "file"])("inlines the packaged chart kit in %s for both tools before local stylesheets", async source => {
  const project = folder(), directory = folder();
  const root = join(folder(), "Resources", "common-skills", "bundled");
  const assets = join(root, "chart", "assets");
  mkdirSync(assets, { recursive: true });
  const css = ".bt-panel{color:rgb(1, 2, 3)}";
  writeFileSync(join(assets, "kit.css"), css);
  writeFileSync(join(project, "botling-kit.css"), ".shadow{}");
  const start = kitLink + '<p class="bt-panel">測試</p>';
  const html = start + " ".repeat(HTML_INPUT_LIMIT - (Buffer.byteLength(JSON.stringify(start)) - 2));
  const file = join(project, "card.html");
  writeFileSync(file, html);
  const tools = coordinator(project, directory, undefined, root);
  const args = source === "html" ? { html } : { file };
  await tools.preview(args);
  const ref = HtmlRenderRef.strip().parse(await tools.render(args));
  const document = offlineDocument(Buffer.from(readHtmlRender(directory, "reply", ref.id)!, "base64"))!;
  expect(document).toBe(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]);
  expect(document).not.toContain(".shadow");
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new (markup: string) => { window: Window } };
  const { window } = new JSDOM(document);
  try {
    expect(window.getComputedStyle(window.document.querySelector(".bt-panel")!).color).toBe("rgb(1, 2, 3)");
  } finally { window.close(); }
  expect(renderDocument(kitLink.replace("botling-kit", "./botling-kit"), undefined, { bundledSkillsRoot: root })).not.toContain(css);
  expect(() => renderDocument(html + " ", undefined, { bundledSkillsRoot: root })).toThrow(/48 KiB/);
  writeFileSync(join(assets, "kit.css"), " ".repeat(CHAT_HTML_DOCUMENT_LIMIT - 3) + "a{}");
  expect(() => renderDocument(kitLink, undefined, { bundledSkillsRoot: root })).toThrow(/128 KiB/);
});

// CS-03: each near miss would be inlined without the exact rel/href/two-attribute match (k1, k3) or resolved beside the file.
it.each([
  '<link rel="stylesheet" href="botling-kit.css" media="print">', '<link rel="preload" href="botling-kit.css">',
  '<link rel="Stylesheet" href="botling-kit.css">', '<link rel="stylesheet" href="./botling-kit.css">',
])("drops the near miss %s with the exact form, in html and file mode", async link => {
  const project = folder(), root = join(folder(), "common-skills", "bundled");
  mkdirSync(join(root, "chart", "assets"), { recursive: true });
  writeFileSync(join(root, "chart", "assets", "kit.css"), ".kit{}");
  writeFileSync(join(project, "botling-kit.css"), ".shadow{}");
  const file = join(project, "card.html");
  writeFileSync(file, link + link + "<p>Keep</p>");
  const exact = expect.stringContaining('exactly as <link rel="stylesheet" href="botling-kit.css">');
  const warnings: string[] = [];
  expect(renderDocument(link + "<p>Keep</p>", undefined, { bundledSkillsRoot: root, warnings })).toBe(renderDocument("<p>Keep</p>"));
  expect(warnings).toEqual([exact]);
  const tools = coordinator(project, folder(), undefined, root);
  await expect(tools.preview({ file })).resolves.toMatchObject({ metadata: { console: [exact] } });
  expect(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]).toBe(renderDocument("<p>Keep</p>"));
  await expect(tools.render({ file })).resolves.toMatchObject({ warnings: [exact] });
});

// The escape writes the closing tag in lower case.
it("keeps a closing style tag in the kit inside the inlined style (k9)", () => {
  const root = join(folder(), "common-skills", "bundled");
  mkdirSync(join(root, "chart", "assets"), { recursive: true });
  writeFileSync(join(root, "chart", "assets", "kit.css"), ".a{}</STYLE><p id=breakout>x</p><style>");
  const document = renderDocument(kitLink, undefined, { bundledSkillsRoot: root });
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new (markup: string) => { window: Window } };
  const { window } = new JSDOM(document);
  try {
    expect(window.document.querySelector("#breakout")).toBeNull();
    expect([...window.document.querySelectorAll("style")].some(style => style.textContent!.includes(".a{}<\\/style><p id=breakout>"))).toBe(true);
  } finally { window.close(); }
});

it.each(["missing", "symlink", "blank"])("warns and drops a %s kit without falling back to the project", async kind => {
  const project = folder(), root = join(folder(), "common-skills", "bundled");
  const assets = join(root, "chart", "assets");
  mkdirSync(assets, { recursive: true });
  const file = join(project, "card.html"), shadow = join(project, "botling-kit.css");
  writeFileSync(file, kitLink + "<p>Keep</p>");
  writeFileSync(shadow, ".shadow{}");
  if (kind === "symlink") symlinkSync(shadow, join(assets, "kit.css"));
  if (kind === "blank") writeFileSync(join(assets, "kit.css"), " \n\t");
  const tools = coordinator(project, folder(), undefined, root);
  const warning = expect.stringContaining("botling-kit.css unavailable");
  await expect(tools.preview({ file })).resolves.toMatchObject({ metadata: { console: [warning] } });
  expect(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]).toBe(renderDocument("<p>Keep</p>"));
  await expect(tools.render({ file })).resolves.toMatchObject({ warnings: [warning] });
});
