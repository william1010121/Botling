// The Gemini app connection (Settings > Engine setup > Gemini app): off by default, and while off nothing listens and no
// html-mcp.json exists. settings.json keys: `htmlMcpEnabled` (on only for a literal true) and `htmlMcpOutputDir` (an
// absolute folder; absent: ~/.local/share/botling/html-out). Turning it on (or starting Botling with it on) listens on
// 127.0.0.1 and writes the files in install.ts; turning it off (or quitting) stops listening and removes html-mcp.json.
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readSettings, type RawSettings } from "../settings";
import { OutsideHtmlTools } from "./html-tools";
import { htmlMcpPaths, removeConnection, writeConnection, type HtmlMcpPaths } from "./install";
import { OutsideMcpServer } from "./server";

export type HtmlMcpSettings = { enabled: boolean; outputDir: string | null };
export type HtmlMcpView = {
  enabled: boolean;
  listening: boolean;
  /** The absolute command to paste into Gemini's Local MCP "Command" field. */
  command: string;
  outputDir: string;
  /** The saved output folder (null: the default). */
  savedOutputDir: string | null;
  problem: string | null;
};

/** The connection's settings from settings.json (a missing or odd value is the default: off). */
export function htmlMcpSettings(raw: RawSettings): HtmlMcpSettings {
  const dir = raw.htmlMcpOutputDir;
  return {
    enabled: raw.htmlMcpEnabled === true,
    outputDir: typeof dir === "string" && isAbsolute(dir.trim()) ? dir.trim() : null,
  };
}

export type OutsideMcpOptions = {
  settingsFile: string;
  home?: string;
  bundledSkillsRoot?: string;
  log?: (line: string) => void;
  /** Test seam: the capture (default: the chat's sandboxed Chromium). */
  capture?: ConstructorParameters<typeof OutsideHtmlTools>[0]["capture"];
};

export class OutsideMcpService {
  readonly paths: HtmlMcpPaths;
  private readonly token = randomBytes(32).toString("hex");
  private server: OutsideMcpServer | null = null;
  private chain: Promise<void> = Promise.resolve();
  private problem: string | null = null;
  private closed = false;

  constructor(private readonly options: OutsideMcpOptions) {
    this.paths = htmlMcpPaths(options.home);
  }

  private settings(): HtmlMcpSettings {
    return htmlMcpSettings(readSettings(this.options.settingsFile));
  }

  /** The output folder now: the saved one, or the default (made if missing). */
  outputDir(): string {
    const saved = this.settings().outputDir;
    if (saved) return saved;
    mkdirSync(this.paths.defaultOutput, { recursive: true });
    return this.paths.defaultOutput;
  }

  view(): HtmlMcpView {
    const settings = this.settings();
    return {
      enabled: settings.enabled,
      listening: !!this.server,
      command: this.paths.shim,
      outputDir: settings.outputDir ?? this.paths.defaultOutput,
      savedOutputDir: settings.outputDir,
      problem: this.problem,
    };
  }

  /** Bring the listener in line with settings.json (one step at a time, so a quick off-on never listens twice). */
  sync(): Promise<void> {
    const next = this.chain.then(() => this.step());
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Stop for good (Botling quits). */
  close(): Promise<void> {
    this.closed = true;
    return this.sync();
  }

  private async step(): Promise<void> {
    const wanted = !this.closed && this.settings().enabled;
    if (wanted === !!this.server) return;
    if (!wanted) { await this.stop(); this.problem = null; return; }
    const tools = new OutsideHtmlTools({ outputDir: () => this.outputDir(), bundledSkillsRoot: this.options.bundledSkillsRoot, capture: this.options.capture });
    const server = new OutsideMcpServer({
      token: this.token, tools, name: "botling-html", version: "1",
      instructions: "Botling renders offline HTML/SVG: html_preview returns a PNG; html_render also saves <name>.html and <name>.png and returns their paths.",
    });
    try {
      const port = await server.listen();
      this.server = server;
      writeConnection(this.paths, port, this.token);
      this.problem = null;
      this.options.log?.(`Gemini app connection listening on 127.0.0.1:${port}`);
    } catch (error) {
      await this.stop();
      await server.close();
      this.problem = `The Gemini app connection could not start: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
      this.options.log?.(this.problem);
    }
  }

  private async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    try { removeConnection(this.paths); } catch (error) { this.options.log?.(`Gemini app connection files: ${(error as Error).message}`); }
    await server?.close();
  }
}
