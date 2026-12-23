// A plugin's contribution points (plugin-platform.md §3.3): every way it adds to Botling, as one flat
// list read from `botling.contributes` or the older `ccb.contributes` (`readManifest` in manifest.ts).
// Pure: the plugin's folder is seen through a `FolderView`, so the registry reads the disk and tests a
// folder in memory. Nothing acts on the list yet (step M3); later steps move commands, keybindings,
// slash, views, tiles and the agent parts onto it. Old shapes are read as they work today:
// `panels` are views in the right panel, a command's `key` is a keybinding, a component folder is a
// card and a tile of the same name, and `ccb.claude` (a Claude Code plugin folder) is an agent part.
import { TabBotDeclaration, TabToolDeclaration, tabInputValidator } from "./tab-declarations";
import { posix } from "node:path";
import { z } from "zod";
import { aboutSizes, spelledSize } from "../components/library";
import type { JSONValue, PluginSetting } from "./manifest";
import { parseTabWhen, type TabWhen } from "../../browser-tab-menu";
import { LEGACY_ANCHOR_SLOT, PLUGIN_SLOT_IDS, SLOT_CAPABILITIES, SLOT_CAPS, SLOT_ENGINES, type PluginSlotId, type SlotCapability } from "../prompt-arch/schema";

/** A plugin folder as `readManifest` sees it; paths are relative to it and "/"-separated. */
export interface FolderView {
  exists(path: string): boolean;
  read(path: string): string | null;
  /** The names in a folder (none when it is not one). */
  list(path: string): string[];
}

/**
 * `settings.section`: a page of Settings (a sandboxed frame in its body); `quickSettings`: a block in the sidebar gear's popover;
 * `rightPanel.section`: a block in a bot's right panel overview, under its tasks (its `forRole` says whose); `bottomPanel`: a panel
 * under the chat, one frame per bot that stays alive while hidden, with a toggle button in the chat header (and `toggle`, one of the
 * plugin's own commands, that the page runs itself: it shows or hides the panel of the bot on screen); `chatHeader`: a button in the chat
 * header (its title) that opens a popover under it with the plugin's frame for the bot on screen; `rightPanel.takeover`: a page that takes the
 * whole right panel's place for one bot while its program part has it open (`ui.takeover`: the component studio's spec); `composerBar`: a
 * one-line frame at the right end of the row above the input box (the pins' row) for the chat on screen, `width` px wide (a hint, at most
 * about half the row), whose click opens a card above it with the plugin's frame again (`ccb.context.surface`: "compact" or "expanded").
 */
export const VIEW_SLOTS = ["rightPanel", "main", "window", "mainTab", "settings.section", "quickSettings", "rightPanel.section", "bottomPanel", "chatHeader", "rightPanel.takeover", "composerBar"] as const;
/** Which bots a `mainTab` view is a tab for, or a `rightPanel.section` / `composerBar` view shows for (a fixed field, not a when-clause): "project" is a project bot. */
export const VIEW_ROLES = ["main", "project", "bots", "any"] as const;
/** A `mainTab` view's roles: those, or "marked": only the bots its plugin marked with `ui.showTab`. */
export const MAIN_TAB_ROLES = [...VIEW_ROLES, "marked"] as const;
/** A `mainTab` view's `chat`: "float" puts the bot's bubble over the tab, opening its chat floating over it (as the Note tab's). */
export const VIEW_CHAT = ["float"] as const;
export const TILE_SURFACES = ["board", "whiteboard", "pin"] as const;
export const STATUS_SLOTS = ["chatHeader", "botRow"] as const;
/**
 * `browser/tab`: a button in the browser pane's toolbar for the tab on screen, on the tabs its `when` matches (browser-tab-menu.ts).
 * `chat/link`: a button that shows beside a link in a chat message while the pointer rests on it (or it has keyboard focus), on the
 * links its `when` matches (the same `when`, read from the link's parsed URL).
 */
export const MENU_SLOTS = ["message/context", "bot/context", "composer/plus", "commandPalette", "message/preview", "browser/tab", "chat/link"] as const;
/** The menus whose entries take a `when` (browser-tab-menu.ts `TabWhen`). */
export const WHEN_MENUS: readonly string[] = ["browser/tab", "chat/link"];
export const HOOKS = ["beforeSend", "afterReply", "toolCall"] as const;
/**
 * Where an old `promptSections` entry went (`after`): right after the line about <show>, right after the results rule, or at the end. For one release
 * (prompt architecture M2) an entry is read as a line of the slot `LEGACY_ANCHOR_SLOT` maps it to, cut to that slot's cap, with a warning; the next release refuses it.
 */
export const PROMPT_ANCHORS = ["show", "results", "end"] as const;
export const PROMPT_ROLES = ["main", "manager", "bot"] as const;
export type PromptAnchor = (typeof PROMPT_ANCHORS)[number];
export type PromptRole = (typeof PROMPT_ROLES)[number];
/** The longest old `promptSections` text a plugin may give (it is cut to its slot's cap, see `PROMPT_ANCHORS`). */
export const PROMPT_SECTION_MAX = 4_000;
/**
 * Tags the core reads itself (reply.ts, heads.ts) or that are HTML: no plugin may take one. A plugin's own
 * tag has a "-" in it, as a custom element does, so it is never an HTML element either.
 */
export const CORE_REPLY_TAGS = [
  "choices", "no-reply", "task", "reaction", "show", "whiteboard", "component", "new-bot", "sub-bot", "remove-sub-bot", "remove-bot", "plugin", "agent-message", "agent-stop",
  "need-folder", "install", "install-build", "give-component", "take-component", "suggest-component", "component-spec", "component-declined",
  "app-screenshot", "open-question", "new-project", "decision-ref", "end", "block", "handoff", "ticket",
] as const;
/** Core tags on their way to the first-party plugin that will own them (plugin-extraction.md §4.2): only that plugin may declare one. */
export const HANDED_TAGS: Readonly<Record<string, string>> = {
  whiteboard: "botling.whiteboard", "install-build": "botling.dev", "app-screenshot": "botling.dev",
  "suggest-component": "botling.component-studio", "component-spec": "botling.component-studio",
};
const PLUGIN_TAG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
export type ViewSlot = (typeof VIEW_SLOTS)[number];
export type ViewRole = (typeof VIEW_ROLES)[number];
export type MainTabRole = (typeof MAIN_TAB_ROLES)[number];
export type TileSurface = (typeof TILE_SURFACES)[number];
/** A `composerBar` view's width (px): the default and the range a manifest may ask for. */
export const COMPOSER_BAR_WIDTH = { default: 240, min: 80, max: 480 } as const;

/** The component folder (`template.html`, `about.md`) a card or tile comes from; `name` is what `<show name>` uses. */
export interface ComponentRef { name: string; dir: string }

export type Contribution = { plugin: string } & (
  | { kind: "command"; id: string; title: string }
  | { kind: "keybinding"; command: string; key: string }
  /** Without `command` the name goes into the message as words, which the bots' rules read (`/design`). */
  | { kind: "slash"; name: string; about: string; command?: string }
  /**
   * `terms`, `after` and `link` are for `settings.section`: the words its search finds it by, the core page it follows, and the popover's link that opens it.
   * `width` is for `composerBar`: how wide its one-line frame is (px).
   */
  | { kind: "view"; bot?: TabBotDeclaration; id: string; title: string; icon?: string; where: ViewSlot; forRole?: MainTabRole; chat?: (typeof VIEW_CHAT)[number]; terms?: string; after?: string; link?: string; toggle?: string; width?: number }
  | ({ kind: "tool" } & TabToolDeclaration)
  | { kind: "tile"; id: string; title: string; sizes: string[]; surfaces: TileSurface[]; component?: ComponentRef }
  | { kind: "card"; id: string; title: string; component?: ComponentRef }
  | { kind: "statusItem"; id: string; where: (typeof STATUS_SLOTS)[number] }
  | { kind: "setting"; key: string; setting: PluginSetting }
  /**
   * `quick` (message menus): a button of its own (tooltip: its title, then `hint`; `locales`: those words in another page language, "zh-Hant") beside the reply's other buttons (or on a result page's preview card, `message/preview`) instead of
   * a row in the "⋯" menu, drawn with the page's icon `icon`; `alt` is its words for a reply that already is a library component.
   * `title`: its own words (default: its command's title). `when` (browser/tab, chat/link): which tabs or links it is for.
   */
  | { kind: "menu"; menu: (typeof MENU_SLOTS)[number]; command: string; title?: string; icon?: string; quick?: boolean; alt?: string; hint?: string; locales?: Record<string, { title?: string; alt?: string; hint?: string }>; when?: TabWhen }
  | { kind: "hook"; hook: (typeof HOOKS)[number] }
  | { kind: "routine"; id: string; cron: string; command: string }
  /** A tag bots may write in a reply (`<tag …>body</tag>`): taken out of the text and handed to the plugin's program part. */
  | { kind: "replyTag"; tag: string }
  /**
   * One line of the prompt architecture's slot `slot`, told to the bots of `roles` (on `engines`, when they have `requires`). `skill` names the plugin's
   * skill the line points to. `legacy` is the `after` of an old `promptSections` entry this was read from (its text cut to the slot's cap).
   */
  | { kind: "promptSlot"; id: string; slot: PluginSlotId; line: string; roles: PromptRole[]; engines?: (typeof SLOT_ENGINES)[number][]; requires?: SlotCapability[]; skill?: string; command?: string; legacy?: PromptAnchor }
  /**
   * A command the bots run: a script of the plugin that Botling runs with Node (or, in the app, as its own `flag` argument), and the
   * guide to it. A prompt slot line names one with `command`; `{{command}}` and `{{docs}}` in it are what the bots are given.
   * Shipped plugins only.
   */
  | { kind: "agentCommand"; id: string; script: string; flag: string; docs: string | null }
  /** Skills (a folder with SKILL.md each), agent definitions and MCP servers for every engine; `claude` is the old Claude Code plugin folder. */
  | { kind: "agent"; claude: string | null; mcp: string | null; skills: { name: string; dir: string }[]; agents: { name: string; file: string }[] }
);
export type ContributionKind = Contribution["kind"];

/**
 * The plugin API (the 2.x minor of `API_VERSION`) a contribution first works on, and its name in the check's report. An app older
 * than that skips it (2.7 on: with a warning on the Plugins page; before 2.7 silently), so a plugin that needs it says so in
 * `engines` (`--check-plugin` errors when the range lets an older app in). Everything not named here has been there since 2.0.
 */
export function contributionApi(contribution: Contribution): { minor: number; feature: string } {
  const c = contribution;
  if (c.kind === "tool") return { minor: 10, feature: `tool ${c.name}` };
  if (c.kind === "view" && c.bot) return { minor: 10, feature: `view ${c.id}: bot` };
  if (c.kind === "menu" && (c.menu === "browser/tab" || c.menu === "chat/link")) return { minor: 7, feature: `menus["${c.menu}"] ${c.command}` };
  if (c.kind === "view" && c.forRole === "marked") return { minor: 7, feature: `view ${c.id}: forRole "marked"` };
  if (c.kind === "view" && c.chat) return { minor: 7, feature: `view ${c.id}: chat "${c.chat}"` };
  const name = c.kind === "menu" ? `menus["${c.menu}"] ${c.command}` : c.kind === "keybinding" ? `keybinding ${c.key}` : c.kind === "slash" ? `slash /${c.name}`
    : c.kind === "setting" ? `setting ${c.key}` : c.kind === "hook" ? `hook ${c.hook}` : c.kind === "replyTag" ? `replyTag <${c.tag}>` : c.kind === "agent" ? "agent part"
    : c.kind === "view" ? `view ${c.id} (${c.where})` : `${c.kind} ${c.id}`;
  return { minor: 0, feature: name };
}

export const ofKind = <K extends ContributionKind>(list: Contribution[], kind: K) =>
  list.filter((contribution): contribution is Extract<Contribution, { kind: K }> => contribution.kind === kind);

const objectValue = z.custom<Record<string, unknown>>((value) => !!value && typeof value === "object" && !Array.isArray(value));
export const isManifestObject = (value: unknown): value is Record<string, unknown> => objectValue.safeParse(value).success;

/** Project known, present fields. A JSON null means the field was omitted. */
export function manifestFields<S extends z.ZodRawShape>(shape: S) {
  const keys = Object.keys(shape);
  return z.preprocess((value) => {
    if (!isManifestObject(value)) return value;
    const entries = keys.flatMap((key) => {
      const entry = Object.hasOwn(value, key) ? value[key] : undefined;
      return entry == null ? [] : [[key, entry]];
    });
    return Object.fromEntries(entries);
  }, z.object(shape));
}

const text = z.string();
const optionalText = text.optional();
const nullableText = text.nullish();
const idTitle = { id: text, title: text };
const commandFields = manifestFields(idTitle);
const inlineKey = z.object({ id: text, key: text });
const keybindingFields = manifestFields({ command: text, key: text });
const slashFields = manifestFields({ name: text, about: text, command: optionalText });
const viewFields = manifestFields({
  ...idTitle,
  icon: optionalText,
  where: optionalText,
  forRole: optionalText,
  chat: optionalText,
  terms: optionalText,
  after: optionalText,
  link: optionalText,
  toggle: optionalText,
});
const viewWidth = z.number().int().min(COMPOSER_BAR_WIDTH.min).max(COMPOSER_BAR_WIDTH.max);
const statusFields = manifestFields({ id: text, where: optionalText });
const settingFields = manifestFields({
  type: text,
  default: z.custom<JSONValue>().optional(),
  title: text,
  options: z.array(z.unknown()).transform((values) => values.filter((value): value is string => text.safeParse(value).success)).optional().catch(undefined),
  secret: z.boolean().optional().catch(undefined),
  env: optionalText.catch(undefined),
  hidden: z.boolean().optional().catch(undefined),
});
const menuFields = manifestFields({ command: text, title: optionalText, icon: optionalText, alt: optionalText, hint: optionalText });
const menuSlot = z.enum(MENU_SLOTS);
const hookValue = z.enum(HOOKS);
const routineFields = manifestFields({ id: text, cron: text, command: text });
const tagFields = manifestFields({ tag: text });
const promptSlotFields = manifestFields({ id: text, slot: text, line: text, skill: optionalText, command: optionalText });
const promptRoles = z.array(z.enum(PROMPT_ROLES)).min(1);
const promptEngines = z.array(z.enum(SLOT_ENGINES)).min(1).nullish();
const promptCapabilities = z.array(z.enum(SLOT_CAPABILITIES)).nullish();
const promptSectionFields = manifestFields({ id: text, text, after: optionalText });
const promptSectionText = text.max(PROMPT_SECTION_MAX).refine((value) => !!value.trim());
const agentCommandFields = manifestFields({ id: text, script: text, flag: text, docs: optionalText });
export const insidePlugin = (path: string) => !path.startsWith("/") && !path.split("/").includes("..");
const pluginPath = text.refine(insidePlugin).transform((path) => posix.normalize(path).replace(/\/+$/, ""));
const visible = (folder: FolderView, path: string) => folder.list(path).filter((name) => !name.startsWith(".")).sort();

/**
 * The contributions in a manifest's `contributes` (and its `claude` folder), with what is wrong. An entry
 * that is wrong is left out. `owned`: ids must start with "<plugin>." (botling manifests; old ones are
 * read as they are, since some settings never had the prefix).
 */
export function readContributions(plugin: string, contributes: unknown, claude: string | undefined, owned: boolean, folder: FolderView): { contributions: Contribution[]; problems: string[]; warnings: string[] } {
  const out: Contribution[] = [];
  const problems: string[] = [];
  /** What is read but will not be next release (an old `promptSections` entry cut to a slot's cap): the entry still loads. */
  const warnings: string[] = [];
  const c = contributes ?? {};
  if (!isManifestObject(c)) return { contributions: claude === undefined ? [] : [agentPart(plugin, claude, {}, folder)], problems: ["contributes has the wrong type."], warnings };

  const list = (key: string): Record<string, unknown>[] => {
    const raw = Object.hasOwn(c, key) ? c[key] : undefined;
    if (raw == null) return [];
    if (!Array.isArray(raw)) { problems.push(`contributes.${key} has the wrong type.`); return []; }
    return raw.flatMap((item: unknown, index) => {
      if (isManifestObject(item)) return [item];
      problems.push(`contributes.${key}.${index} has the wrong type.`);
      return [];
    });
  };
  const fields = <T>(entry: Record<string, unknown>, path: string, schema: z.ZodType<T>): T | null => {
    const parsed = schema.safeParse(entry);
    if (parsed.success) return parsed.data;
    const name = String(parsed.error.issues[0]!.path[0]);
    const missing = !Object.hasOwn(entry, name) || entry[name] == null;
    problems.push(`${path} ${missing ? "is missing" : "has the wrong type for"} ${name}.`);
    return null;
  };
  function* entries<T>(key: string, schema: z.ZodType<T>) {
    for (const [index, entry] of list(key).entries()) {
      const path = `contributes.${key}.${index}`;
      const data = fields(entry, path, schema);
      if (data) yield { data, entry };
    }
  }
  const seen = new Map<string, Set<string>>();
  /** Whether an id may be used: the plugin's prefix (when `owned`) and not declared twice. */
  const ownId = (label: string, id: string) => {
    if (owned && !id.startsWith(`${plugin}.`)) { problems.push(`${label} "${id}" must start with "${plugin}.".`); return false; }
    const ids = seen.get(label) ?? new Set<string>();
    seen.set(label, ids);
    if (ids.has(id)) { problems.push(`${label} "${id}" is declared twice.`); return false; }
    ids.add(id);
    return true;
  };
  const oneOf = <T extends string>(allowed: readonly T[], value: string | undefined, fallback: T): T | null =>
    value === undefined ? fallback : (allowed as readonly string[]).includes(value) ? value as T : null;
  const named = (values: readonly string[]) => (values.length === 1 ? values[0]! : values.slice(0, -1).join(", ") + " or " + values.at(-1));

  const commands = list("commands");
  commands.forEach((entry, index) => {
    const f = fields(entry, `contributes.commands.${index}`, commandFields);
    if (f && ownId("Command", f.id)) out.push({ kind: "command", plugin, id: f.id, title: f.title });
  });
  // An old command's own shortcut (`key`), then the keybindings.
  for (const entry of commands) {
    const key = inlineKey.safeParse(entry);
    if (key.success) out.push({ kind: "keybinding", plugin, command: key.data.id, key: key.data.key });
  }
  for (const { data: f } of entries("keybindings", keybindingFields)) {
    out.push({ kind: "keybinding", plugin, command: f.command, key: f.key });
  }
  for (const { data: f } of entries("slash", slashFields)) {
    out.push({ kind: "slash", plugin, name: f.name, about: f.about, ...(f.command !== undefined ? { command: f.command } : {}) });
  }
  for (const key of ["panels", "views"]) for (const { data: f, entry } of entries(key, viewFields)) {
    const where = oneOf(VIEW_SLOTS, f.where, "rightPanel");
    if (!where) { problems.push(`View "${f.id}": where "${f.where}" must be ${named(VIEW_SLOTS)}.`); continue; }
    const rolled = where === "mainTab" || where === "rightPanel.section" || where === "composerBar";
    if (!rolled && f.forRole !== undefined) { problems.push(`View "${f.id}": forRole is only for where "mainTab", "rightPanel.section" or "composerBar".`); continue; }
    const roles: readonly MainTabRole[] = where === "mainTab" ? MAIN_TAB_ROLES : VIEW_ROLES;
    const forRole = rolled ? oneOf(roles, f.forRole, "any") : null;
    if (rolled && !forRole) { problems.push(`View "${f.id}": forRole "${f.forRole}" must be ${named(roles)}.`); continue; }
    if (f.chat !== undefined && where !== "mainTab") { problems.push(`View "${f.id}": chat is only for where "mainTab".`); continue; }
    const chat = f.chat === undefined ? null : oneOf(VIEW_CHAT, f.chat, "float");
    if (f.chat !== undefined && !chat) { problems.push(`View "${f.id}": chat "${f.chat}" must be ${VIEW_CHAT.join(" or ")}.`); continue; }
    if (where !== "settings.section" && (f.terms !== undefined || f.after !== undefined || f.link !== undefined)) { problems.push(`View "${f.id}": terms, after and link are only for where "settings.section".`); continue; }
    if (where !== "bottomPanel" && f.toggle !== undefined) { problems.push(`View "${f.id}": toggle is only for where "bottomPanel".`); continue; }
    if (f.toggle !== undefined && !f.toggle.startsWith(`${plugin}.`)) { problems.push(`View "${f.id}": toggle "${f.toggle}" must be a command of this plugin ("${plugin}.…").`); continue; }
    const { width } = entry;
    if (width != null && where !== "composerBar") { problems.push(`View "${f.id}": width is only for where "composerBar".`); continue; }
    const pixels = viewWidth.safeParse(width);
    if (width != null && !pixels.success) {
      problems.push(`View "${f.id}": width must be a whole number of pixels from ${COMPOSER_BAR_WIDTH.min} to ${COMPOSER_BAR_WIDTH.max}.`); continue;
    }
    const bot = TabBotDeclaration.safeParse(entry.bot);
    if (entry.bot != null && (where !== "mainTab" || !bot.success)) {
      problems.push(`View "${f.id}": invalid mainTab bot declaration.`);
    }
    if (ownId("View", f.id)) out.push({
      kind: "view", plugin, id: f.id, title: f.title, ...(f.icon !== undefined ? { icon: f.icon } : {}), where, ...(forRole ? { forRole } : {}), ...(chat ? { chat } : {}),
      ...(f.toggle !== undefined ? { toggle: f.toggle } : {}),
      ...(f.terms !== undefined ? { terms: f.terms } : {}), ...(f.after !== undefined ? { after: f.after } : {}), ...(f.link !== undefined ? { link: f.link } : {}),
      ...(pixels.success ? { width: pixels.data } : {}),
      ...(where === "mainTab" && bot.success ? { bot: bot.data } : {}),
    });
  }
  const toolNames = new Set<string>();
  for (const entry of list("tools").slice(0, 50)) {
    const parsed = TabToolDeclaration.safeParse(entry);
    if (!parsed.success) { problems.push("Invalid tab tool declaration."); continue; }
    const tool = parsed.data;
    if (toolNames.has(tool.name) || !tool.views.every(id => out.some(view => view.kind === "view" && view.where === "mainTab" && view.id === id))) {
      problems.push(`Tab tool "${tool.name}" repeats a name or refers to an unknown mainTab.`);
      continue;
    }
    if (!tabInputValidator(tool.inputSchema)) { problems.push(`Tab tool "${tool.name}" has an invalid or oversized inputSchema.`); continue; }
    toolNames.add(tool.name);
    out.push({ kind: "tool", plugin, ...tool });
  }
  tiles: for (const { data: f, entry } of entries("tiles", commandFields)) {
    const sizes: string[] = [];
    for (const size of Array.isArray(entry.sizes) ? entry.sizes : ["2x2"]) {
      const parsed = text.safeParse(size);
      const spelled = parsed.success ? spelledSize(parsed.data) : null;
      if (!spelled) { problems.push(`Tile "${f.id}": size "${String(size)}" is not a Board size (for example 2x1).`); continue tiles; }
      if (!sizes.includes(spelled)) sizes.push(spelled);
    }
    const surfaces = Array.isArray(entry.surfaces) ? entry.surfaces : [...TILE_SURFACES];
    const unknown = surfaces.find((surface) => !(TILE_SURFACES as readonly unknown[]).includes(surface));
    if (unknown !== undefined) { problems.push(`Tile "${f.id}": surface "${String(unknown)}" must be ${named(TILE_SURFACES)}.`); continue; }
    if (ownId("Tile", f.id)) out.push({ kind: "tile", plugin, id: f.id, title: f.title, sizes, surfaces: surfaces as TileSurface[] });
  }
  for (const { data: f } of entries("cards", commandFields)) {
    if (ownId("Card", f.id)) out.push({ kind: "card", plugin, id: f.id, title: f.title });
  }
  // A folder of components: each is a card (`<show>`) and a tile (Board, whiteboard, pin), as today.
  const components = path(c, "components");
  if (components) for (const name of visible(folder, components)) {
    const dir = posix.join(components, name);
    if (!folder.exists(`${dir}/template.html`)) continue;
    const component = { name, dir };
    out.push({ kind: "card", plugin, id: `${plugin}.${name}`, title: name, component });
    out.push({ kind: "tile", plugin, id: `${plugin}.${name}`, title: name, sizes: aboutSizes(folder.read(`${dir}/about.md`) ?? ""), surfaces: [...TILE_SURFACES], component });
  }
  for (const { data: f } of entries("statusItems", statusFields)) {
    const where = oneOf(STATUS_SLOTS, f.where, "chatHeader");
    if (!where) { problems.push(`Status item "${f.id}": where "${f.where}" must be ${named(STATUS_SLOTS)}.`); continue; }
    if (ownId("Status item", f.id)) out.push({ kind: "statusItem", plugin, id: f.id, where });
  }
  if (Object.hasOwn(c, "settings") && c.settings != null) {
    if (!isManifestObject(c.settings)) problems.push("contributes.settings has the wrong type.");
    else for (const [key, raw] of Object.entries(c.settings)) {
      if (!isManifestObject(raw)) {
        problems.push(`contributes.settings.${key} has the wrong type.`);
        continue;
      }
      const parsed = fields(raw, `Setting "${key}"`, settingFields);
      if (!parsed || !ownId("Setting", key)) continue;
      const setting: PluginSetting = {
        type: parsed.type,
        ...(parsed.default === undefined ? {} : { default: parsed.default }),
        title: parsed.title,
        ...(parsed.options === undefined ? {} : { options: parsed.options }),
        ...(parsed.secret === undefined ? {} : { secret: parsed.secret }),
        ...(parsed.env === undefined ? {} : { env: parsed.env }),
        ...(parsed.hidden === undefined ? {} : { hidden: parsed.hidden }),
      };
      out.push({ kind: "setting", plugin, key, setting });
    }
  }
  if (Object.hasOwn(c, "menus") && c.menus != null) {
    if (!isManifestObject(c.menus)) problems.push("contributes.menus has the wrong type.");
    else for (const [key, items] of Object.entries(c.menus)) {
      const slot = menuSlot.safeParse(key);
      if (!slot.success) { problems.push(`Menu "${key}" is not one of ${MENU_SLOTS.join(", ")} (skipped; the rest of the plugin loads).`); continue; }
      const menu = slot.data;
      for (const [index, item] of (Array.isArray(items) ? items : [items]).entries()) {
        const path = `contributes.menus.${menu}.${index}`;
        if (!isManifestObject(item)) {
          problems.push(`${path} has the wrong type.`);
          continue;
        }
        const f = fields(item, path, menuFields);
        if (!f) continue;
        const quick = item.quick === true;
        if (menu === "message/preview" && !quick) { problems.push(`${path}: a preview card's menu entry must be quick.`); continue; }
        const rawWhen = item.when;
        if (rawWhen !== undefined && !WHEN_MENUS.includes(menu)) { problems.push(`${path}: when is only for the "browser/tab" and "chat/link" menus.`); continue; }
        const read = rawWhen === undefined ? {} : parseTabWhen(rawWhen);
        if (read.problem) { problems.push(`${path}: ${read.problem}`); continue; }
        const locales: Record<string, { title?: string; alt?: string; hint?: string }> = {};
        if (isManifestObject(item.locales)) {
          for (const [language, words] of Object.entries(item.locales).slice(0, 10)) {
            if (!isManifestObject(words)) continue;
            const given = (key: string) => {
              const word = text.safeParse(Object.hasOwn(words, key) ? words[key] : undefined);
              return word.success ? word.data.slice(0, 400) : undefined;
            };
            const [title, alt, hint] = [given("title"), given("alt"), given("hint")];
            locales[language.slice(0, 20)] = { ...(title !== undefined ? { title } : {}), ...(alt !== undefined ? { alt } : {}), ...(hint !== undefined ? { hint } : {}) };
          }
        }
        out.push({ kind: "menu", plugin, menu, command: f.command, ...(f.title !== undefined ? { title: f.title.slice(0, 200) } : {}), ...(Object.keys(locales).length ? { locales } : {}), ...(f.icon !== undefined ? { icon: f.icon.slice(0, 40) } : {}), ...(quick ? { quick: true } : {}), ...(f.alt !== undefined ? { alt: f.alt.slice(0, 200) } : {}), ...(f.hint !== undefined ? { hint: f.hint.slice(0, 400) } : {}), ...(read.when ? { when: read.when } : {}) });
      }
    }
  }
  if (Object.hasOwn(c, "hooks") && c.hooks != null) {
    if (!Array.isArray(c.hooks)) problems.push("contributes.hooks has the wrong type.");
    else for (const hook of c.hooks) {
      const parsed = hookValue.safeParse(hook);
      if (parsed.success) out.push({ kind: "hook", plugin, hook: parsed.data });
      else problems.push(`Hook "${String(hook)}" must be ${named(HOOKS)}.`);
    }
  }
  for (const { data: f } of entries("routines", routineFields)) {
    if (ownId("Routine", f.id)) out.push({ kind: "routine", plugin, id: f.id, cron: f.cron, command: f.command });
  }
  for (const { data: f } of entries("replyTags", tagFields)) {
    const handed = Object.hasOwn(HANDED_TAGS, f.tag) ? HANDED_TAGS[f.tag] : undefined;
    const reserved = (CORE_REPLY_TAGS as readonly string[]).includes(f.tag) || Object.hasOwn(Object.prototype, f.tag);
    if (handed !== undefined ? handed !== plugin : reserved || !PLUGIN_TAG.test(f.tag) || f.tag.length > 40) {
      problems.push(handed !== undefined || reserved
        ? `Reply tag "${f.tag}" is Botling's own.`
        : `Reply tag "${f.tag}" must be lowercase words joined by "-" (like "deploy-status"), at most 40 characters.`);
      continue;
    }
    if (out.some((other) => other.kind === "replyTag" && other.tag === f.tag)) { problems.push(`Reply tag "${f.tag}" is declared twice.`); continue; }
    out.push({ kind: "replyTag", plugin, tag: f.tag });
  }
  for (const { data: f, entry } of entries("promptSlots", promptSlotFields)) {
    if (!(PLUGIN_SLOT_IDS as readonly string[]).includes(f.slot)) {
      problems.push(f.slot === "work.rules"
        ? `Prompt slot "${f.id}": work.rules is filled by the orchestration rules, a plugin may use ${named(PLUGIN_SLOT_IDS)}.`
        : `Prompt slot "${f.id}": slot "${f.slot}" must be ${named(PLUGIN_SLOT_IDS)}.`);
      continue;
    }
    const slot = f.slot as PluginSlotId;
    const cap = SLOT_CAPS[slot].entry;
    if (!f.line.trim() || /[\r\n]/.test(f.line)) { problems.push(`Prompt slot "${f.id}": its line must be one non-empty line (no line breaks).`); continue; }
    if (f.line.length > cap) { problems.push(`Prompt slot "${f.id}": its line is ${f.line.length} characters; slot ${slot} takes at most ${cap}. Keep the line short and put the detail in the plugin's skill.`); continue; }
    if (/^\s*[-*•]/.test(f.line)) { problems.push(`Prompt slot "${f.id}": write the line without a leading list marker (the app adds it).`); continue; }
    const roles = promptRoles.safeParse(entry.roles ?? PROMPT_ROLES);
    if (!roles.success) { problems.push(`Prompt slot "${f.id}": roles must be a list of ${named(PROMPT_ROLES)}.`); continue; }
    const engines = promptEngines.safeParse(entry.engines);
    if (!engines.success) { problems.push(`Prompt slot "${f.id}": engines must be a list of ${named(SLOT_ENGINES)}.`); continue; }
    const requires = promptCapabilities.safeParse(entry.requires);
    if (!requires.success) { problems.push(`Prompt slot "${f.id}": requires must be a list of ${named(SLOT_CAPABILITIES)}.`); continue; }
    if (f.skill !== undefined && !ownSkill(f.skill)) { problems.push(`Prompt slot "${f.id}": skill "${f.skill}" must name a skill of this plugin as "${plugin}:<skill folder>".`); continue; }
    if (ownId("Prompt slot", f.id)) {
      out.push({
        kind: "promptSlot", plugin, id: f.id, slot, line: f.line, roles: PROMPT_ROLES.filter((role) => roles.data.includes(role)),
        ...(engines.data ? { engines: SLOT_ENGINES.filter((engine) => engines.data?.includes(engine)) } : {}),
        ...(requires.data?.length ? { requires: SLOT_CAPABILITIES.filter((need) => requires.data?.includes(need)) } : {}),
        ...(f.skill !== undefined ? { skill: f.skill } : {}), ...(f.command !== undefined ? { command: f.command } : {}),
      });
    }
  }
  // The old `promptSections`, for one release: each entry is a line of the slot its `after` maps to, cut to that slot's cap (the warning names it).
  for (const { data: f, entry } of entries("promptSections", promptSectionFields)) {
    const after = oneOf(PROMPT_ANCHORS, f.after, "end");
    if (!after) { problems.push(`Prompt section "${f.id}": after "${f.after}" must be ${named(PROMPT_ANCHORS)}.`); continue; }
    if (!promptSectionText.safeParse(f.text).success) { problems.push(`Prompt section "${f.id}": its text must be 1 to ${PROMPT_SECTION_MAX} characters.`); continue; }
    const roles = promptRoles.safeParse(entry.roles ?? PROMPT_ROLES);
    if (!roles.success) {
      problems.push(`Prompt section "${f.id}": roles must be a list of ${named(PROMPT_ROLES)}.`);
      continue;
    }
    const command = nullableText.safeParse(entry.command);
    if (!command.success) { problems.push(`Prompt section "${f.id}": command has the wrong type.`); continue; }
    const slot = LEGACY_ANCHOR_SLOT[after];
    const cut = oneLine(f.text, SLOT_CAPS[slot].entry);
    if (cut.changed) {
      const what = cut.line.endsWith("…") ? `cut to ${SLOT_CAPS[slot].entry} characters (${f.text.length} written)` : "joined into one line";
      warnings.push(`Prompt section "${f.id}" of ${plugin} (promptSections) is read as one line of the slot ${slot}, ${what}. Move the detail into the plugin's skill and declare the line in contributes.promptSlots; the next release refuses a promptSections text that is longer than one line.`);
    }
    if (ownId("Prompt section", f.id)) out.push({ kind: "promptSlot", plugin, id: f.id, slot, line: cut.line, roles: PROMPT_ROLES.filter((role) => roles.data.includes(role)), legacy: after, ...(command.data != null ? { command: command.data } : {}) });
  }
  for (const { data: f } of entries("agentCommands", agentCommandFields)) {
    if (!insidePlugin(f.script) || (f.docs !== undefined && !insidePlugin(f.docs))) { problems.push(`Agent command "${f.id}": script and docs must be relative paths inside the plugin folder.`); continue; }
    if (!/^--[a-z][a-z-]*$/.test(f.flag)) { problems.push(`Agent command "${f.id}": flag "${f.flag}" must look like --make-page.`); continue; }
    if (ownId("Agent command", f.id)) out.push({ kind: "agentCommand", plugin, id: f.id, script: posix.normalize(f.script), flag: f.flag, docs: f.docs === undefined ? null : posix.normalize(f.docs) });
  }
  // Skills and agents as provider-layer.md §8.4 names them (`contributes.skills`, `contributes.agents`).
  const agent = { skills: path(c, "skills"), agents: path(c, "agents"), mcp: path(c, "mcp") };
  if (claude !== undefined || agent.skills || agent.agents || agent.mcp) out.push(agentPart(plugin, claude ?? null, agent, folder));
  return { contributions: out, problems, warnings };

  /** Whether `name` ("<plugin>:<skill folder>") names a skill this plugin ships (a folder with a SKILL.md in its `skills` folder or its Claude part's). */
  function ownSkill(name: string): boolean {
    const [owner, skill, ...rest] = name.split(":");
    if (owner !== plugin || !skill || rest.length || !/^[A-Za-z0-9_-]{1,64}$/.test(skill)) return false;
    // `c` is narrowed to an object only in the body above, not in this hoisted function: read the one key through a Record.
    const skills = (c as Record<string, unknown>).skills;
    const own = pluginPath.safeParse(skills);
    return [claude && posix.join(claude, "skills"), own.data].some((dir) => !!dir && folder.exists(`${dir}/${skill}/SKILL.md`));
  }

  /** A folder or file the manifest names, when it is a relative path inside the plugin. */
  function path(object: Record<string, unknown>, key: string): string | null {
    const value = Object.hasOwn(object, key) ? object[key] : undefined;
    if (value == null) return null;
    const parsed = pluginPath.safeParse(value);
    if (parsed.success) return parsed.data;
    problems.push(text.safeParse(value).success ? `contributes.${key} "${value}" must be a relative path inside the plugin folder.` : `contributes.${key} has the wrong type.`);
    return null;
  }
}

/**
 * `text` as one line of at most `cap` characters: runs of white space (line breaks too) become one space, a leading list marker goes, and a longer text is cut at
 * a word and ends in "…" (never inside a `{{placeholder}}`). `changed`: the text was not already such a line.
 */
export function oneLine(text: string, cap: number): { line: string; changed: boolean } {
  const trimmed = text.trim();
  const joined = trimmed.replace(/\s+/g, " ");
  const flat = joined.replace(/^[-*•]\s+/, "");
  if (flat.length <= cap) return { line: flat, changed: joined !== trimmed };
  let cut = flat.slice(0, cap - 1);
  const open = cut.lastIndexOf("{{");
  if (open !== -1 && cut.indexOf("}}", open) === -1) cut = cut.slice(0, open);
  const space = cut.lastIndexOf(" ");
  if (space > cap / 2) cut = cut.slice(0, space);
  return { line: `${cut.replace(/[\s,;:.]+$/, "")}…`, changed: true };
}

/** The agent part: a Claude Code plugin folder's skills/, agents/ and .mcp.json, and the folders the manifest names. */
function agentPart(plugin: string, claude: string | null, named: { skills?: string | null; agents?: string | null; mcp?: string | null }, folder: FolderView): Contribution {
  const skillDirs = [claude && posix.join(claude, "skills"), named.skills].filter((dir): dir is string => !!dir);
  const agentDirs = [claude && posix.join(claude, "agents"), named.agents].filter((dir): dir is string => !!dir);
  const claudeMcp = claude ? posix.join(claude, ".mcp.json") : null;
  return {
    kind: "agent", plugin, claude,
    mcp: named.mcp ?? (claudeMcp && folder.exists(claudeMcp) ? claudeMcp : null),
    skills: skillDirs.flatMap((dir) => visible(folder, dir).filter((name) => folder.exists(`${dir}/${name}/SKILL.md`)).map((name) => ({ name, dir: `${dir}/${name}` }))),
    agents: agentDirs.flatMap((dir) => visible(folder, dir).filter((name) => name.endsWith(".md")).map((name) => ({ name: name.slice(0, -3), file: `${dir}/${name}` }))),
  };
}
