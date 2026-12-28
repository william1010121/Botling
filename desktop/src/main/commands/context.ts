// What the local commands (those in MAIN_COMMANDS) need from main.ts, as one narrow object: main keeps the windows,
// sessions and state, and hands the commands only this.
import type { WebContents } from "electron";
import type { Command, CommandType, UpdateView } from "../../contract";
import type { ServerClient as CoreClient } from "../../main-v3/server-client";
import type { BrowserHost } from "../browser-host";
import type { ReportTheme } from "../report-theme";
import type { OldServer } from "../old-server";
import type { Updater } from "../updates";

export interface MainCommandContext {
  /** The core process: `call` returns a result or throws; `request` returns the response envelope. */
  readonly core: Pick<CoreClient, "call" | "request">;
  /** The audit trail of what the security checks refused or noticed. */
  note(entry: string): void;
  /** Makes the model's copies of the large pictures among files about to be attached. */
  preparePictures(paths: readonly string[]): Promise<void>;
  /** Tests read these through globals main.ts sets (`__botlingOpenedResults` and the others). */
  readonly openedResults: string[];
  /** An older botlingd the window is attached to (old-server.ts). */
  readonly oldServer: Pick<OldServer, "view" | "restart">;
  readonly openedReleases: string[];
  readonly storageDrags: string[];
  readonly linkDrags: string[];
  /** The in-app browser of the window that owns `contents`. */
  browserFor(contents: WebContents): Pick<BrowserHost, "open" | "openFile"> | null;
  /** Serves `html` once from `botling-card://page/<token>`; returns that URL. */
  addPage(html: string, panel?: boolean, markdown?: boolean, panelId?: string, csp?: string): string;
  /** The chat's and KaTeX's stylesheets a Markdown result page is drawn with. */
  markdownStyles(): { chatCSS: string; katexCSS: string };
  /** Settings → Appearance → Report pages, now. */
  reportTheme(): ReportTheme;
  /** Whether the app is drawn dark now. */
  appDark(): boolean;
  /** botling.tickets' report drawing script (ticket-report-page.ts). */
  reportPageScript(): string;
  readonly updater: Pick<Updater, "check" | "peek" | "download" | "releasePage">;
  announce(view: UpdateView): UpdateView;
  /** One install request at a time (a release's download and restart). */
  withInstallRequest<T>(action: () => Promise<T>): Promise<T>;
  restartWithContinuation(): Promise<void>;
}

/** One handler per command type: its command (narrowed to its type), the window that sent it, and the plugin it came through (if any). */
export type CommandHandlers = {
  [T in CommandType]?: (cmd: Extract<Command, { type: T }>, sender: WebContents, via?: { plugin: string }) => unknown;
};
