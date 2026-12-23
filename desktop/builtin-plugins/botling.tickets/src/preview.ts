// `ticket report T-01 --preview`: the saved report.md and its cards drawn as the tab draws them (preview-page.ts), as PNG
// files the worker can look at. Headless Chrome (or another Chromium browser) renders them: no window, no focus. A long
// report is cut into pages so each image stays readable at the size a model sees it.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { HTML_PREVIEW_WIDTH } from "../../../plugin-sdk/research-tickets";
import { bodyChars, repeatLines, repeatedNumbers } from "./report-facts";
import { projectRoot, readMdReport, ticketOf } from "../../../plugin-sdk/tickets/store";

/** The report's width in the preview: the width the app previews a chat card at. */
export const PREVIEW_WIDTH = HTML_PREVIEW_WIDTH;
/** The height of one preview image; a longer report gives more images. */
export const PREVIEW_PAGE = 1400;
/** Pages drawn at most; a longer report is cut off (the answer says so). */
export const PREVIEW_PAGES = 8;
const RUN_MS = 30_000;

const MAC_APPS = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser", "Google Chrome Canary"];
const ON_PATH = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];

/** The browser to draw with: BOTLING_CHROME, else a Chromium browser in /Applications or on PATH; null when none is there. */
export function findChrome(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string | null {
  if (env.BOTLING_CHROME) return exists(env.BOTLING_CHROME) ? env.BOTLING_CHROME : null;
  const candidates = [
    ...(process.platform === "darwin" ? MAC_APPS.map(name => `/Applications/${name}.app/Contents/MacOS/${name}`) : []),
    ...(env.PATH ?? "").split(delimiter).filter(Boolean).flatMap(dir => ON_PATH.map(name => join(dir, name))),
  ];
  return candidates.find(exists) ?? null;
}

/** The page of one pass: the drawing script inline, then the call with the report (`<` escaped so no text ends the script). */
export function previewPage(script: string, data: object) {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:#000}</style>`
    + `</head><body><script>${script.replace(/<\/script/gi, "<\\/script")}</script><script>ticketPreview(${json})</script></body></html>`;
}

function run(chrome: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile(chrome, args, { timeout: RUN_MS, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

/** `bodyChars` and `repeatedNumbers`: report-facts.ts, printed beside the images. */
export type Preview = {
  id: string; theme: "dark" | "light"; width: number; height: number; images: string[]; missingCards: string[]; cutOff: boolean;
  bodyChars: number; repeatedNumbers: string[];
};

/**
 * Draws the ticket's saved report.md (attached or not) into `.bot/tickets/<id>/preview-<n>.png` (older ones of a longer
 * draw removed). Throws when there is no report.md or no browser to draw with.
 */
export async function previewReport(folder: string, id: string, theme: "dark" | "light" = "dark", chrome = findChrome()): Promise<Preview> {
  // The saved report.md and its cards as the tab would draw them (one missing or past a limit: null), attached or not.
  const root = projectRoot(folder), ticket = ticketOf(root, id).id;
  const draft = readMdReport(root, ticket, false);
  if (!draft) throw new Error(`Save .bot/tickets/${ticket}/report.md first; --preview draws it with its cards.`);
  if (!chrome) throw new Error("report --preview draws with Google Chrome or another Chromium browser, and found none (BOTLING_CHROME names one).");
  const script = readFileSync(join(__dirname, "preview-page.js"), "utf8");
  const cards = Object.fromEntries(draft.cards);
  const dir = join(root, ".bot", "tickets", ticket);
  const work = mkdtempSync(join(tmpdir(), "botling-ticket-preview-"));
  const flags = (height: number) => ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check",
    "--mute-audio", `--user-data-dir=${join(work, "profile")}`, `--window-size=${PREVIEW_WIDTH},${height}`, "--virtual-time-budget=3000"];
  try {
    const page = (name: string, data: object) => {
      const file = join(work, name);
      writeFileSync(file, previewPage(script, { text: draft.text, cards, theme, width: PREVIEW_WIDTH, ...data }));
      return pathToFileURL(file).href;
    };
    // First pass: the report's whole height (the frame one pixel tall, so the height read is its content's).
    const dom = await run(chrome, [...flags(PREVIEW_PAGE), "--dump-dom", page("measure.html", { height: 1, top: 0 })]);
    const height = Number(/data-height="(\d+)"/.exec(dom)?.[1]);
    if (!Number.isFinite(height) || height <= 0) throw new Error("The preview could not measure the report.");
    const count = Math.min(Math.ceil(height / PREVIEW_PAGE), PREVIEW_PAGES);
    const images: string[] = [];
    for (let n = 0; n < count; n++) {
      const top = n * PREVIEW_PAGE, tall = Math.min(PREVIEW_PAGE, height - top);
      const png = join(dir, `preview-${n + 1}.png`);
      await run(chrome, [...flags(tall), `--screenshot=${png}`, page(`page-${n + 1}.html`, { height, top })]);
      if (!existsSync(png)) throw new Error("The browser drew no image.");
      images.push(png);
    }
    for (let n = count + 1; existsSync(join(dir, `preview-${n}.png`)); n++) rmSync(join(dir, `preview-${n}.png`));
    const missingCards = [...draft.cards].filter(([, card]) => card === null).map(([name]) => `cards/${name}.html`);
    return {
      id: ticket, theme, width: PREVIEW_WIDTH, height, images, missingCards, cutOff: height > PREVIEW_PAGE * PREVIEW_PAGES,
      bodyChars: bodyChars(draft.text), repeatedNumbers: repeatLines(repeatedNumbers(draft.text, draft.cards)),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
