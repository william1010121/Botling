// The Gemini app connection (Settings > Engine setup > Gemini app): off by default, and while off nothing listens and no
// connection file exists. settings.json keys: `htmlMcpEnabled` (on only for a literal true), `htmlMcpOutputDir` and
// `htmlMcpReadRoot` (absolute folders; absent: ~/.local/share/botling/html-out for both). Turning it on (or starting
// Botling with it on) makes a new token, listens on 127.0.0.1 and writes the files in install.ts; turning it off (or
// quitting) stops listening and removes the connection files that still hold this run's token.
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { readSettings, type RawSettings } from "../settings";
import { OutsideHtmlTools } from "./html-tools";
import { htmlMcpPaths, ownedFolder, removeConnection, writeConnection, type HtmlMcpPaths } from "./install";
import { OutsideMcpServer } from "./server";

export type HtmlMcpSettings = { enabled: boolean; outputDir: string | null; readRoot: string | null };
export type HtmlMcpView = {
  enabled: boolean;
  listening: boolean;
  /** The absolute command to paste into Gemini's Local MCP "Command" field. */
  command: string;
  outputDir: string;
  readRoot: string;
  /** Saved folders (null: the default). */
  savedOutputDir: string | null;
  savedReadRoot: string | null;
  problem: string | null;
};

const folder = (value: unknown): string | null => (typeof value === "string" && value.trim() && isAbsolute(value.trim()) && value.length <= 4096 ? value.trim() : null);

/** The connection's settings from settings.json (a missing or odd value is the default: off). */
export function htmlMcpSettings(raw: RawSettings): HtmlMcpSettings {
  return {
    enabled: Object.hasOwn(raw, "htmlMcpEnabled") && raw.htmlMcpEnabled === true,
    outputDir: Object.hasOwn(raw, "htmlMcpOutputDir") ? folder(raw.htmlMcpOutputDir) : null,
    readRoot: Object.hasOwn(raw, "htmlMcpReadRoot") ? folder(raw.htmlMcpReadRoot) : null,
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

type Running = { server: OutsideMcpServer; token: string; epoch: number };

export class OutsideMcpService {
  readonly paths: HtmlMcpPaths;
  private running: Running | null = null;
  private epoch = 0;
  private chain: Promise<void> = Promise.resolve();
  private problem: string | null = null;
  private closed = false;

  constructor(private readonly options: OutsideMcpOptions) {
    this.paths = htmlMcpPaths(options.home);
  }

  private settings(): HtmlMcpSettings {
    // A damaged or unreadable settings.json reads as {}: off (CS-12).
    return htmlMcpSettings(readSettings(this.options.settingsFile));
  }

  /** The output folder now: the saved one (must exist) or the default (made, 0700). Canonical. */
  outputDir(): string {
    const saved = this.settings().outputDir;
    if (!saved) return ownedFolder(this.paths.defaultOutput, 0o700);
    const real = realpathSync.native(saved);
    if (!lstatSync(real).isDirectory()) throw new Error("Output folder unavailable.");
    return real;
  }

  /** The folder `file` may be read from now: the saved one, else the output folder. Canonical. */
  readRoot(): string {
    const saved = this.settings().readRoot;
    if (!saved) return this.outputDir();
    const real = realpathSync.native(saved);
    if (!lstatSync(real).isDirectory()) throw new Error("Readable folder unavailable.");
    return real;
  }

  view(): HtmlMcpView {
    const settings = this.settings();
    return {
      enabled: settings.enabled,
      listening: !!this.running,
      command: this.paths.shim,
      outputDir: settings.outputDir ?? this.paths.defaultOutput,
      readRoot: settings.readRoot ?? settings.outputDir ?? this.paths.defaultOutput,
      savedOutputDir: settings.outputDir,
      savedReadRoot: settings.readRoot,
      problem: this.problem,
    };
  }

  /** Bring the listener in line with settings.json (one step at a time; a call during a step waits for it). */
  sync(): Promise<void> {
    const next = this.chain.then(() => this.step());
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Stop for good (Botling quits): no listener, the connection files of this run removed. */
  close(): Promise<void> {
    this.closed = true;
    return this.sync();
  }

  private async step(): Promise<void> {
    const wanted = !this.closed && this.settings().enabled;
    if (wanted && this.running) return;
    if (!wanted) { await this.stop(); this.problem = null; return; }
    const token = randomBytes(32).toString("hex");
    const epoch = ++this.epoch;
    const tools = new OutsideHtmlTools({
      outputDir: () => this.outputDir(),
      readRoot: () => this.readRoot(),
      // The call's run is still the current one and the switch is still on, read again at each check (CS-02).
      live: () => !this.closed && this.running?.epoch === epoch && this.settings().enabled,
      bundledSkillsRoot: this.options.bundledSkillsRoot,
      capture: this.options.capture,
    });
    const server = new OutsideMcpServer({
      token, tools, name: "botling-html", version: "1",
      instructions: "Botling renders offline HTML/SVG: html_preview returns a PNG; html_render also saves <name>.html and <name>.png and returns their paths.",
    });
    try {
      const port = await server.listen();
      this.running = { server, token, epoch };
      // Turned off (or closed) while listening started: undo at once.
      if (this.closed || !this.settings().enabled) { await this.stop(); return; }
      writeConnection(this.paths, port, token);
      this.problem = null;
      this.options.log?.(`Gemini app connection listening on 127.0.0.1:${port}`);
    } catch (error) {
      await this.stop();
      // The message names the file or step, never the token (L-015).
      this.problem = `The Gemini app connection could not start: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
      this.options.log?.(this.problem);
    }
  }

  private async stop(): Promise<void> {
    const running = this.running;
    this.running = null;
    if (!running) return;
    try { removeConnection(this.paths, running.token); } catch (error) { this.options.log?.(`Gemini app connection files: ${(error as Error).message}`); }
    await running.server.close();
  }
}
