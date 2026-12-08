// Component templates run in the existing sandboxed card frames. Only this window's
// ApprovalSheet can grant a command, and these grants belong to the adapter profile.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { ComponentInfoView, DisplayView, type MessageView } from "../../contract";
import { errorText } from "../../core/error-text";
import { ComponentCommands, type Runner } from "../../core/components/commands";
import { ComponentLibrary } from "../../core/components/library";
import { displayView, ImageRegistry } from "../../core/components/service";
import { CARDS_PLUGIN } from "../../core/plugins/app-features";
import { projectShows } from "../../core/reply";
import { ProcessLedger } from "../../core/process/ledger";
import { killTree } from "../../core/process/kill-tree";
import { stateFile } from "../../core/state-file";
import { openInside } from "./plugin-compat";

const approval = z.object({
  folder: z.string().max(4_000).refine(isAbsolute),
  kind: z.enum(["run", "detail"]),
  command: z.string().min(1).max(20_000),
});
const approvals = z.array(approval);

export function cardFolder(path: string): string | null {
  try {
    if (!isAbsolute(path)) return null;
    const real = realpathSync.native(path);
    return real.length <= 4_000 && statSync(real).isDirectory() ? real : null;
  } catch { return null; }
}

class CardCommands extends ComponentCommands {
  private readonly grants;

  constructor(root: string, runner?: Runner) {
    // This adapter uses its own grants, with distinct namespaces for commands and Detail templates.
    super("", runner);
    this.grants = stateFile({ path: join(root, "v5-adapter", "card-approvals.json"), dataDir: root,
      schema: approvals, fallback: () => [], onCorrupt: "fallback" });
  }

  private has(kind: "run" | "detail", command: string, folder: string): boolean {
    return this.grants.read().some((grant) => grant.kind === kind && grant.command === command && grant.folder === folder);
  }

  override isApproved(command: string, folder: string): boolean { return this.has("run", command, folder); }

  override isDetailApproved(template: string | null, folder: string): boolean {
    return template === null || this.has("detail", template, folder);
  }

  override approve(): never { throw new Error("Card approvals require a matching ApprovalSheet."); }

  allow(command: string, detail: string | null, folder: string): void {
    const current = this.grants.read();
    const add = (kind: "run" | "detail", line: string) => {
      if (!current.some((grant) => grant.kind === kind && grant.command === line && grant.folder === folder)) {
        current.push(approval.parse({ kind, command: line, folder }));
      }
    };
    add("run", command);
    if (detail) add("detail", detail);
    this.grants.write(current);
  }
}

class CardLibrary extends ComponentLibrary {
  private readonly cached = new Map<string, { stamp: string; text: string | null }>();

  constructor(private readonly locations: readonly string[]) {
    let ready = false;
    super(() => ready ? [...locations] : []);
    ready = true;
    this.rescan();
  }

  private cardFile(name: string, file: string, max: number): string | null {
    if (!this.names.includes(name)) return null;
    for (const root of this.locations) {
      const template = openInside(root, [name, "template.html"], 1_000_000, false);
      if (!template.ok) continue;
      const path = join(root, name, file);
      const stamp = fileStamp(path);
      const cached = this.cached.get(path);
      if (cached && cached.stamp === stamp) return cached.text;
      const opened = openInside(root, [name, file], max);
      const text = opened.ok ? opened.bytes?.toString("utf8") ?? null : null;
      if (text !== null && stamp !== null && stamp === fileStamp(path)) {
        this.cached.set(path, { stamp, text });
        if (this.cached.size > 512) this.cached.delete(this.cached.keys().next().value!);
      }
      return text;
    }
    return null;
  }

  override template(name: string): string | null { return this.cardFile(name, "template.html", 1_000_000); }
  override about(name: string): string { return this.cardFile(name, "about.md", 64 * 1024) ?? ""; }
}

function fileStamp(path: string): string | null {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null;
  } catch { return null; }
}

export function boardComponents(root: string, shipped: string, runner?: Runner, audit?: (entry: string) => void) {
  const commands = new CardCommands(root, runner);
  const ledger = new ProcessLedger(join(root, "v5-adapter", "card-children.json"));
  const close = () => {
    try { ledger.endLeftovers(); }
    catch (error) { audit?.(`Card command cleanup could not finish: ${errorText(error)}`); }
  };
  close();
  commands.onPid = (pid, alive) => {
    try { if (alive) ledger.record(pid); else ledger.forget(pid); }
    catch { if (alive) killTree(pid, "SIGKILL"); }
  };
  return {
    root,
    close,
    library: new CardLibrary([join(root, "plugins", "ccb-components", "components"), join(shipped, CARDS_PLUGIN, "components")]),
    commands,
    images: new ImageRegistry(),
  };
}

export type BoardComponents = ReturnType<typeof boardComponents>;

export function componentInfos(library: ComponentLibrary): Record<string, ComponentInfoView> {
  return Object.fromEntries(library.names.flatMap((name) => {
    const parsed = ComponentInfoView.safeParse(library.info(name));
    return name.length <= 200 && parsed.success ? [[name, parsed.data]] : [];
  }));
}

/** Holds the immutable source separately so a run never replaces the original data or command. */
export function componentLine(context: BoardComponents, line: MessageView, folder: string | null, key: (index: number) => string): MessageView {
  if (line.role !== "bot" || !line.text.includes("<show")) return line;
  const { body, displays } = projectShows(line.text);
  if (!displays.length || displays.length + (line.displays?.length ?? 0) > 20) return line;
  const cards = displays.map((display, index) => {
    const view = displayView(context, display, key(index), line.role, folder ?? "");
    if (!folder) Object.assign(view, { command: null, folder: null, detail: null, card: null, every: null, status: null });
    if (view.card !== null) view.card = `${line.id}/${index}`;
    return view;
  });
  if (cards.some((view) => !context.library.names.includes(view.name) || !context.library.template(view.name) || !DisplayView.safeParse(view).success)) return line;
  return { ...line, text: body, displays: [...cards, ...(line.displays ?? [])] };
}
