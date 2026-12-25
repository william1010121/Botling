// The width of a reply that holds a choices, approval, install or restart-hold card, as the chat page really lays it
// out (test/fixtures/choices-width/entry.ts: Web/src/main.ts drawing the messages, with the chat's own stylesheets),
// in offscreen Electron windows that are never shown. The card keeps its size; the reply around it is not limited by it.
// With CHOICES_SHOT set it saves a picture (1100px, board) of a two-column render card with an open question there.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inlineTokens } from "../../../Web/kit/build.mjs";

const desktop = join(__dirname, "../..");

type Row = { row: number; reply: number; bubble: number; card: number | null; component: number | null; render: number | null };
type Page = { overflow: number; rows: Record<string, Row> };

const probe = `(() => {
  const width = (el) => el ? Math.round(el.getBoundingClientRect().width) : null;
  const rows = {};
  for (const row of document.querySelectorAll("#messages .row:not(.user)[data-id]")) {
    const bubble = row.querySelector(".bubble");
    const holder = row.querySelector(":scope > .bot-column, :scope > .speaker-column, :scope > .reaction-message-column");
    rows[row.dataset.id] = { row: width(row), reply: width(holder ?? bubble), bubble: width(bubble),
      card: width(row.querySelector('.ic-card[data-card="choices"], .ic-card[data-card="approval"], .ic-card[data-card="install"], .ic-card[data-card="restart-hold"]')),
      component: width([...row.querySelectorAll(".component")].find((el) => !el.closest(".wide-part"))),
      render: width(row.querySelector(".wide-part")) };
  }
  const scroller = document.getElementById("scroller");
  return { overflow: Math.max(scroller.scrollWidth - scroller.clientWidth, document.documentElement.scrollWidth - innerWidth), rows };
})()`;

const runner = `const { app, BrowserWindow } = require("electron");
const fs = require("fs");
if (app.dock) app.dock.hide();
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  try {
    // Drawn: the render card's frame is in (its document is read asynchronously), and for a picture it has its height.
    const drawn = (win, check) => win.webContents.executeJavaScript("new Promise((done) => { const again = () => { const frame = document.querySelector('#messages .wide-part iframe'); if (" + check + ") requestAnimationFrame(() => requestAnimationFrame(() => done())); else setTimeout(again, 20); }; again(); })");
    const open = async (width, height, search, check = "frame") => {
      const win = new BrowserWindow({ show: false, focusable: false, width, height, useContentSize: true, webPreferences: { offscreen: true } });
      await win.loadFile(process.env.LAYOUT_PAGE, { search });
      await drawn(win, check);
      return win;
    };
    const out = {};
    for (const style of ["board", "bubble"]) for (const width of [1150, 360]) {
      const win = await open(width, 900, "style=" + style);
      out[style + "-" + width] = await win.webContents.executeJavaScript(fs.readFileSync(process.env.LAYOUT_PROBE, "utf8"));
      win.destroy();
    }
    for (const style of ["board", "bubble"]) for (const width of [1150, 360]) {
      const win = await open(width, 900, "library=choices&style=" + style);
      out["library-" + style + "-" + width] = await win.webContents.executeJavaScript(fs.readFileSync(process.env.LAYOUT_PROBE, "utf8"));
      win.destroy();
    }
    if (process.env.CHOICES_SHOT) {
      const win = await open(1100, 640, "style=board&only=column-render-open", "frame && frame.getBoundingClientRect().height > 100");
      // The nested frame paints after it has its size: take pictures until the card's own words are in one.
      const box = await win.webContents.executeJavaScript("(() => { const r = document.querySelector('#messages .wide-part').getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; })()");
      const lit = (image) => { const pixels = image.toBitmap(); let count = 0; for (let at = 0; at < pixels.length; at += 4) if (pixels[at] > 200 && pixels[at + 1] > 200 && pixels[at + 2] > 200) count++; return count; };
      while (lit(await win.webContents.capturePage(box)) < 100) await new Promise((done) => setTimeout(done, 50));
      fs.writeFileSync(process.env.CHOICES_SHOT, (await win.webContents.capturePage()).toPNG());
      win.destroy();
    }
    process.stdout.write("LAYOUT " + JSON.stringify(out) + "\\n");
  } catch (error) { process.stdout.write("LAYOUT-ERROR " + String(error && error.stack || error) + "\\n"); }
  app.exit(0);
});`;

const dir = mkdtempSync(join(tmpdir(), "botling-choices-width-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function layout(): Promise<Record<string, Page>> {
  await build({ entryPoints: [join(desktop, "test/fixtures/choices-width/entry.ts")], bundle: true, format: "iife", target: "chrome130",
    outfile: join(dir, "entry.js"), nodePaths: [join(desktop, "node_modules")], loader: { ".css": "text" }, logLevel: "silent" });
  const chat = join(desktop, "../Web/src/chat.css");
  writeFileSync(join(dir, "chat.css"), inlineTokens(readFileSync(chat, "utf8"), chat));
  const frame = pathToFileURL(join(desktop, "src/renderer/chat-frame/frame.css"));
  writeFileSync(join(dir, "page.html"), `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="chat.css"><link rel="stylesheet" href="${frame}"></head>
<body><div id="top-area"></div><main id="scroller"><div id="messages" role="log"></div></main><div id="pin-area"></div><div id="composer-slot"></div><script src="entry.js"></script></body></html>`);
  writeFileSync(join(dir, "probe.js"), probe);
  writeFileSync(join(dir, "main.cjs"), runner);
  const env: NodeJS.ProcessEnv = { ...process.env, LAYOUT_PAGE: join(dir, "page.html"), LAYOUT_PROBE: join(dir, "probe.js") };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require("electron") as unknown as string, [join(dir, "main.cjs")], { env, encoding: "utf8", timeout: 90_000 });
  const line = result.stdout.split("\n").find((text) => text.startsWith("LAYOUT"));
  if (process.env.CHOICES_DEBUG) console.log(line);
  if (!line?.startsWith("LAYOUT ")) throw new Error(`offscreen layout failed: ${line ?? ""}\n${result.stderr}`);
  return JSON.parse(line.slice("LAYOUT ".length)) as Record<string, Page>;
}

describe.runIf(process.platform === "darwin" || !!process.env.DISPLAY)("a reply holding a choices card, as laid out (offscreen window)", () => {
  let pages: Record<string, Page>;
  beforeAll(async () => { pages = await layout(); }, 120_000);
  const rows = (page: string) => Object.entries(pages[page]!.rows);
  const holds = ["column-render-open", "column-text-open", "plain-render-open", "plain-text-open", "group-render", "reaction-render", "ignore-render", "unfolded-render", "unfolded-text", "install", "restart", "approval"];

  it("draws every case", () => {
    for (const page of ["board-1150", "board-360", "bubble-1150", "bubble-360"]) for (const id of holds) expect(pages[page]!.rows[id]?.card, `${page} ${id}`).toBeGreaterThan(200);
  });

  it("board style: every reply fills the board, with or without a render card", () => {
    for (const [id, row] of rows("board-1150")) {
      expect(row.row, id).toBeGreaterThan(1000);
      if (/install|restart|approval/.test(id)) continue; // notices are not notes of the board: the card is all that shows
      expect(row.reply, id).toBe(row.row);
      if (row.render !== null) expect(row.render, id).toBeGreaterThan(1000);
    }
  });

  it("bubble style: a reply with a wide part fills the column; one without keeps the 520px look", () => {
    for (const [id, row] of rows("bubble-1150")) {
      if (row.render !== null) {
        expect(row.reply, id).toBeGreaterThan(600);
        expect(row.render, id).toBeGreaterThan(600);
      } else if (row.card !== null) expect(row.reply, id).toBe(520);
    }
  });

  it("the card itself keeps its size, whatever is around it", () => {
    for (const [id, row] of rows("bubble-1150")) if (row.card !== null) expect(row.card, id).toBe(/install|restart|approval/.test(id) ? 520 : 488);
    for (const [id, row] of rows("board-1150")) if (row.card !== null) expect(row.card, id).toBe(520);
  });

  it("with a `choices` component in the library it is drawn instead of the built-in card, and the 520px rules match nothing", () => {
    for (const page of ["library-board-1150", "library-bubble-1150"]) for (const id of ["column-render-open", "column-text-open", "plain-render-open", "group-render"]) {
      const row = pages[page]!.rows[id]!;
      expect(row.card, `${page} ${id}`).toBeNull();
      expect(row.component, `${page} ${id}`).not.toBeNull();
      if (row.render !== null || page === "library-board-1150") expect(row.reply, `${page} ${id}`).toBeGreaterThan(1000);
    }
  });

  it("a 360px window has no horizontal overflow, and no card runs past its row", () => {
    for (const page of ["board-360", "bubble-360"]) {
      expect(pages[page]!.overflow, page).toBeLessThanOrEqual(0);
      for (const [id, row] of rows(page)) if (row.card !== null) {
        expect(row.card, `${page} ${id}`).toBeGreaterThan(200);
        expect(row.card, `${page} ${id}`).toBeLessThanOrEqual(row.row);
      }
    }
  });
});
