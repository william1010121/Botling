// A bot's reply split into what the chat shows and the tags the app acts on, ported from the
// Swift `ReplyParser` (Sources/ClaudeCodeBotCore/ReplyParser.swift). Same tags, same rules:
// - tags inside code (```fenced``` or `inline`) are examples, not requests;
// - <choices> becomes buttons (the last block wins; every block comes out of the text); blocks that name their
//   question (`<choices question="…">`, `multiple="true"`) are a group of up to 5 answered together (questions.ts);
// - <no-reply/> means "nothing for the user" (only a turn claude started itself may go unshown);
// - <task …/> lines (the task cards, removed in 2.5) come out of the text silently, so an older or other bot's never shows;
// - <reaction …/> on a line of its own sets the bot's own reaction;
// - <show> becomes a component display (kept in 1.x's `displays` format; 2.0 does not draw them yet);
// - a tag a plugin declares (`replyTags`, plugins/contributions.ts) comes out of the text, drawn nowhere in the
//   chat, and is handed to that plugin; with none declared nothing here changes (<whiteboard> is
//   botling.whiteboard's this way);
// - the other requests (<component>, <plugin>, <install>, <new-bot>, <new-project>, …) are
//   parsed and taken out of the text, so the chat never shows raw tags; 2.0 acts on none of them yet
//   and says so (bot.ts).
// Offsets are UTF-16, as NSString's and the chat page's.
import { refreshSeconds } from "./components/library";
import { REACTION_PALETTE } from "./briefing";
import { isGroupBlock, isMultiple, questionGroup, type Question } from "./questions";

export type BotRequest =
  | { kind: "component"; name: string; request: string }
  | { kind: "plugin"; request: string }
  | { kind: "folder"; path: string }
  | { kind: "install"; source: string }
  /** `machine` (`<new-bot name="…" machine="…">`, M5-04d): the bot is made on that machine; absent: on this one. */
  | { kind: "newBot"; name: string; job: string; machine?: string }
  /**
   * A `<sub-bot …>` or `<remove-sub-bot …/>` tag. Sub bots were removed (2026-12-18); a bot whose session still knows the tags
   * gets one app note saying so (server/projects.ts), never silence. Parsed for one version, then the tags go (plan §6.5).
   */
  | { kind: "subBot"; name: string; task?: string }
  | { kind: "removeSubBot"; name: string }
  /**
   * A bot asks to take a project or bot out of Botling (`<remove-bot name="…" path="folder"/>`), as the left column's
   * Remove does; the app asks the user on a card first. `path` tells same-named bots apart.
   */
  | { kind: "removeBot"; name: string; path?: string }
  /** The owner's follow-up for an agent it owns (`<agent-message to="agent id">words</agent-message>`). */
  | { kind: "agentMessage"; to: string; text: string }
  /** The owner stops an agent it owns (`<agent-stop to="agent id"/>`). */
  | { kind: "agentStop"; to: string }
  /** `machine` (M5-04d): a project on another machine is not added from here; the main bot is told so. */
  | { kind: "newProject"; folder: string; task: string; machine?: string }
  | { kind: "openQuestion"; from: string }
  /** `id`: the ask a card worker's nameless chart request was handed to Maintainer under (`<give-component bot="…" id="…">`); without it the reply answers no card (it is the bot's plain give). */
  | { kind: "giveComponent"; bot: string; name: string; id?: string }
  | { kind: "takeComponent"; bot: string; name: string }
  | { kind: "componentDeclined"; id: string; reason: string };

export interface Choice { label: string; detail?: string; recommended: boolean }
export interface Display { name: string; data: string; at?: number; command?: string; id?: string; refresh?: number; savedAt?: number; [key: string]: unknown }
export interface ReactionAction { messageId: string; emoji: string; present: boolean }
export interface CompletionSignal { kind: "end" | "block"; evidence: string }

/** A tag a plugin declared, as the bot wrote it (`<deploy-status env="prod">{"ok":true}</deploy-status>`). */
export interface PluginTag { revision?: string; tag: string; attributes: Record<string, string>; body: string }

export interface Parsed {
  /** Plugins' tags outside code, in order; absent when there are none. */
  pluginTags?: PluginTag[];
  /** Several questions answered together (`<choices question="…">` blocks); absent for a plain <choices>. `choices` is then the first one's options. */
  questions?: Question[];
  body: string;
  choices: Choice[] | null;
  requests: BotRequest[];
  reactions: ReactionAction[];
  displays: Display[];
  completionSignals: CompletionSignal[];
  decisionReference: string | null;
}

const decisionReferenceTag = () => /^ {0,3}<decision-ref\s+id="([0-9A-Fa-f-]{36})"\s*\/>[ \t]*$/gm;
const quotedHTMLRegion = () => /<(pre|code|blockquote)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi;
const choicesBlock = () => /<choices((?:\s+[A-Za-z-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*)\s*>\s*([\s\S]*?)\s*<\/choices>/g;
// `machine="…"` belongs to <new-bot> only (the lookbehind): a <component> with one is not a request, as before.
const requestTag = () => /<(component|new-bot)\s+name\s*=\s*"([^"]+)"(?:(?<=<new-bot\s+name\s*=\s*"[^"]+")\s+machine\s*=\s*"([^"]*)")?\s*>\s*([\s\S]*?)\s*<\/\1>/g;
const subBotTag = () => /<sub-bot((?:\s+[A-Za-z-]+\s*=\s*(?:"[^"]*"|'[^']*'))+)\s*(?:\/>|>\s*([\s\S]*?)\s*<\/sub-bot>)/g;
const removeSubBotTag = () => /<remove-sub-bot\s+name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:\/>|>\s*<\/remove-sub-bot>)/g;
const removeBotTag = () => /<remove-bot((?:\s+[A-Za-z-]+\s*=\s*(?:"[^"]*"|'[^']*'))+)\s*(?:\/>|>\s*<\/remove-bot>)/g;
const pluginTag = () => /<plugin>\s*([\s\S]*?)\s*<\/plugin>/g;
const agentMessageTag = () => /<agent-message\s+to\s*=\s*(?:"([^"]*)"|'([^']*)')\s*>\s*([\s\S]*?)\s*<\/agent-message>/g;
const agentStopTag = () => /<agent-stop\s+to\s*=\s*(?:"([^"]*)"|'([^']*)')\s*\/?>(?:\s*<\/agent-stop>)?/g;
const folderTag = () => /<need-folder>\s*([\s\S]*?)\s*<\/need-folder>/g;
const installTag = () => /<install>\s*([\s\S]*?)\s*<\/install>/g;
const listTag = () => /<(give|take)-component\s+bot\s*=\s*(?:"([^"]*)"|'([^']*)')(?:\s+id\s*=\s*(?:"([^"]*)"|'([^']*)'))?\s*>\s*([\s\S]*?)\s*<\/\1-component>/g;
const declinedTag = () => /<component-declined\s+id\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:\/>|>\s*([\s\S]*?)\s*<\/component-declined>)/g;
const taskTag = () => /<task((?:\s+[A-Za-z-]+\s*=\s*(?:"[^"]*"|'[^']*'))+)\s*\/?>(?:[ \t]*<\/task>)?/g;
const noReplyTag = () => /<no-reply\s*\/>|<no-reply>\s*<\/no-reply>/g;
const ticketTag = () => /<ticket(\s+(?:[A-Za-z-]+\s*=\s*(?:"[^"]*"|'[^']*')\s*)+)(?:\/>|>\s*<\/ticket>)/g;
const openQuestionTag = () => /<open-question\s+from\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:\/>|>\s*<\/open-question>)/g;
const projectTag = () => /<new-project\s+folder\s*=\s*"([^"]+)"(?:\s+machine\s*=\s*"([^"]*)")?\s*(?:\/>|>\s*([\s\S]*?)\s*<\/new-project>)/g;
export const showTag = () => /<show((?:\s+[A-Za-z-]+\s*=\s*(?:"[^"]*"|'[^']*'))+)\s*(?:\/>|>\s*([\s\S]*?)\s*<\/show>)/g;
/** The tags plugins declare now (set by the core when its plugins change); parseReply reads them by default. */
let declaredTags: readonly string[] = [];
const tagName = (tag: string) => /^[a-z][a-z0-9-]{0,39}$/.test(tag);
let externalWhiteboard: (() => string | null) | undefined;
export function setPluginTags(tags: readonly string[], whiteboard?: () => string | null) {
  declaredTags = [...new Set(tags)].filter(tagName);
  externalWhiteboard = whiteboard;
}
export const pluginTagNames = (reply?: string): readonly string[] =>
  (reply === undefined || reply.includes("<whiteboard")) && externalWhiteboard?.() ? [...declaredTags, "whiteboard"] : declaredTags;
const declaredTag = (tags: readonly string[]) => new RegExp(`<(${tags.join("|")})((?:\\s+[A-Za-z-]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'))?)*)\\s*(?:\\/>|>\\s*([\\s\\S]*?)\\s*<\\/\\1>)`, "g");
/**
 * Plugin tags whose body is also meant for the chat: only the tag itself leaves the reply, its words stay as plain text (`<pin-say>` of botling.pin-area: a card's
 * answer is copied into the card, the chat keeps it). Every other plugin tag leaves the reply whole.
 */
export const BODY_STAYS_TAGS: readonly string[] = ["pin-say"];
/** The most of a plugin tag's body handed on. */
export const PLUGIN_TAG_BODY_MAX = 100_000;
const attributeTag = () => /([A-Za-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const codeRegion = () => /(`{3,}|~{3,})[\s\S]*?(?:\1|$(?![\s\S]))|`[^`\n]+`/g;
const reactionTag = () => /^ {0,3}<reaction message="([0-9A-Fa-f-]{36})" emoji="([^"]+)" present="(true|false)"\/>[ \t]*$/gm;
const terminalTag = () => /<(end|block)>([\s\S]*?)<\/\1>/g;

const MARKER = "";
const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const trimWS = (s: string) => s.replace(/^[ \t  -​　]+|[ \t  -​　]+$/g, "");
const trimAll = (s: string) => s.replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");

/** A tag's attributes, names lowercased, with &quot; &#39; &lt; &gt; &amp; read back. */
export function attributes(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of text.matchAll(attributeTag())) {
    const value = (match[2] ?? match[3] ?? "")
      .replaceAll("&quot;", "\"").replaceAll("&#39;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    found[match[1]!.toLowerCase()] = value;
  }
  return found;
}

/**
 * Ticket mode's filing line: the tag that ends the reply's last line, taken out. A tag anywhere else, or in code, a quote,
 * an indented block or an unclosed html-reply, is words like any other. Only a turn that is filed is read for one.
 */
export function ticketLine(reply: string): { body: string; ticket?: Record<string, string> } {
  let body = reply;
  let ticket: Record<string, string> | undefined;
  for (;;) {
    const text = body.trimEnd(), mask = masked(text);
    const hit = hits(new RegExp(`${ticketTag().source}$`, "g"), mask)[0];
    if (!hit) break;
    const before = mask.slice(0, hit.index), line = text.slice(before.lastIndexOf("\n") + 1);
    if (/^(?: {4}|\t| {0,3}>)/.test(line) || before.split("<html-reply").length > before.split("</html-reply>").length
      || hits(quotedHTMLRegion(), mask).some(quote => quote.index <= hit.index && hit.index < quote.index + quote.length)) break;
    ticket = attributes(group(text, hit, 0));
    body = trimAll(text.slice(0, hit.index));
  }
  return { body, ...(ticket ? { ticket } : {}) };
}

/** The text with every code character replaced by a space (same length). */
export function masked(text: string): string {
  return text.replace(codeRegion(), (match) => " ".repeat(match.length));
}

interface Hit { index: number; length: number; spans: ([number, number] | undefined)[] }

/** Matches of a pattern in `mask`, with where each group is (positions valid in the text too: same length). */
function hits(pattern: RegExp, mask: string): Hit[] {
  const withIndices = new RegExp(pattern.source, pattern.flags.includes("d") ? pattern.flags : `${pattern.flags}d`);
  return [...mask.matchAll(withIndices)].map((match) => ({
    index: match.index!, length: match[0].length,
    spans: (match.indices ?? []).slice(1).map((span) => (span ? [span[0], span[1]] as [number, number] : undefined)),
  }));
}

/** Group `i` of a hit, read from `text` (an optional group that took no part reads as ""). */
const group = (text: string, hit: Hit, i: number) => { const span = hit.spans[i]; return span ? text.slice(span[0], span[1]) : ""; };

/** `ReplyParser.saysNoReply`: the reply carries <no-reply/> outside code. */
export function saysNoReply(reply: string): boolean {
  let outside = masked(reply);
  // a <no-reply/> inside a kept body (`BODY_STAYS_TAGS`) is part of words the chat shows: it does not make the whole reply one that says nothing
  const kept = declaredTags.filter((tag) => BODY_STAYS_TAGS.includes(tag));
  if (kept.length) for (const hit of hits(declaredTag(kept), outside)) outside = outside.slice(0, hit.index) + " ".repeat(hit.length) + outside.slice(hit.index + hit.length);
  return noReplyTag().test(outside);
}

function choiceFrom(line: string): Choice | null {
  let text = trimWS(line);
  let recommended = false;
  if (text.startsWith("*") || text.startsWith("★")) {
    recommended = true;
    text = text.slice(1);
  } else if (text.startsWith("-") || text.startsWith("•")) {
    text = text.slice(1);
  }
  const bar = text.indexOf("|");
  const parts = (bar >= 0 ? [text.slice(0, bar), text.slice(bar + 1)] : [text]).map(trimWS);
  const label = parts[0];
  if (!label) return null;
  const choice: Choice = { label, recommended };
  if (parts.length > 1 && parts[1]) choice.detail = parts[1];
  return choice;
}

/** `words` without any tag plugins declared (outside code): a tag inside a kept body is not dispatched, and does not show as raw text in the chat. */
function withoutPluginTags(words: string, tags: readonly string[]): string {
  let out = words;
  let mask = masked(words);
  for (const hit of hits(declaredTag(tags), mask).reverse()) {
    out = out.slice(0, hit.index) + out.slice(hit.index + hit.length);
    mask = mask.slice(0, hit.index) + mask.slice(hit.index + hit.length);
  }
  return trimAll(out);
}

/** Project just the admitted plugin tags, keeping any other markup for the caller. */
export function stripPluginTags(reply: string, tags: readonly string[]): string {
  const own = tags.filter(tagName);
  if (!own.length) return reply;
  const mask = masked(reply);
  const matches = hits(declaredTag(own), mask);
  let text = reply;
  for (const hit of matches.reverse()) {
    const name = group(reply, hit, 0);
    const opened = hit.spans[1] ? mask.indexOf(">", hit.spans[1][1]) + 1 : 0;
    const end = hit.index + hit.length;
    const body = BODY_STAYS_TAGS.includes(name) && hit.spans[2]
      ? withoutPluginTags(reply.slice(opened, end - `</${name}>`.length), own) : "";
    text = text.slice(0, hit.index) + body + text.slice(end);
  }
  return matches.length ? trimAll(text) : reply;
}

/** Project only show tags outside code. Other reply controls stay available to their owner. */
export function projectShows(reply: string): { body: string; displays: Display[] } {
  const removed: { index: number; length: number }[] = [];
  const displays = takeShows(reply, masked(reply), (index, length) => { removed.push({ index, length }); }, true);
  if (!displays.length) return { body: reply, displays };
  let visible = "";
  let start = 0;
  const offsets = removed.reverse().map(({ index, length }) => {
    visible += reply.slice(start, index);
    start = index + length;
    return visible.length;
  });
  visible += reply.slice(start);
  const body = trimAll(visible);
  const lead = visible.length - visible.trimStart().length;
  displays.forEach((display, index) => { display.at = Math.min(body.length, Math.max(0, offsets[index]! - lead)); });
  return { body, displays };
}

function takeShows(text: string, mask: string, replace: (index: number, length: number, marker: string) => void, keepInvalid: boolean): Display[] {
  const displays: Display[] = [];
  for (const hit of hits(showTag(), mask).reverse()) {
    const found = attributes(group(text, hit, 0));
    const body = group(text, hit, 1);
    const name = found.name ?? "";
    const command = found.command?.trim() || undefined;
    const data = body ? body : "null";
    let marker = "";
    let good = !body;
    if (!good) { try { JSON.parse(data); good = true; } catch { good = false; } }
    if (name && good) {
      const display: Display = { name, data };
      if (command) display.command = command;
      const id = found.id?.trim();
      if (id) display.id = id;
      // refresh="2s" reruns its command while the card is on screen (`ComponentRefresh.seconds`).
      const refresh = found.refresh !== undefined ? refreshSeconds(found.refresh) : null;
      if (refresh !== null) display.refresh = refresh;
      displays.unshift(display);
      marker = MARKER;
    }
    if (marker || !keepInvalid) replace(hit.index, hit.length, marker);
  }

  return displays;
}

/** `ReplyParser.parseAll`. */
export function parseReply(reply: string, tags: readonly string[] = declaredTags): Parsed {
  let text = reply;
  let mask = masked(reply);
  const replace = (index: number, length: number, inText: string, inMask = inText) => {
    text = text.slice(0, index) + inText + text.slice(index + length);
    mask = mask.slice(0, index) + inMask + mask.slice(index + length);
  };
  const requests: BotRequest[] = [];
  /** Matches outside code, last first; each is taken out of the reply. */
  const take = (pattern: () => RegExp, found: (groups: string[]) => void, firstOnly = false) => {
    let matches = hits(pattern(), mask);
    if (firstOnly) matches = matches.slice(0, 1);
    for (const hit of matches.reverse()) {
      found(hit.spans.map((_, i) => group(text, hit, i)));
      replace(hit.index, hit.length, "");
    }
  };

  // Every <show> with good JSON is kept, its place marked until the rest is taken out.
  const displays = takeShows(text, mask, replace, false);

  // Plugins' tags: every one leaves the text and is handed on, in order.
  const pluginTags: PluginTag[] = [];
  const revision = tags === declaredTags && reply.includes("<whiteboard") ? externalWhiteboard?.() : null;
  const own = tags.filter(tagName);
  if (revision) own.push("whiteboard");
  if (own.length) for (const hit of hits(declaredTag(own), mask).reverse()) {
    const name = group(text, hit, 0);
    const body = group(text, hit, 2);
    // A tag of `BODY_STAYS_TAGS` leaves only its markup: its words stay in the reply, where the chat shows them (the plugin gets a copy of the words as the chat shows them).
    if (BODY_STAYS_TAGS.includes(name) && hit.spans[2]) {
      // The words are cut from `text`, not read from the match: the match ran on the mask, where `\s*` also ate a code span or fence at either end of the body.
      const opened = mask.indexOf(">", hit.spans[1]![1]) + 1;
      const words = withoutPluginTags(trimAll(text.slice(opened, hit.index + hit.length - `</${name}>`.length)), own);
      pluginTags.unshift({ tag: name, attributes: attributes(group(text, hit, 1)), body: parseReply(words, []).body.slice(0, PLUGIN_TAG_BODY_MAX) });
      if (words) replace(hit.index, hit.length, words, masked(words));
      else replace(hit.index, hit.length, "");
      continue;
    }
    pluginTags.unshift({ tag: name, attributes: attributes(group(text, hit, 1)), body: body.slice(0, PLUGIN_TAG_BODY_MAX), ...(name === "whiteboard" && revision ? { revision } : {}) });
    replace(hit.index, hit.length, "");
  }

  const reactions: ReactionAction[] = [];
  const quoted = hits(quotedHTMLRegion(), mask);
  const overlapsQuoted = (hit: Hit) => quoted.some((q) => q.index < hit.index + hit.length && hit.index < q.index + q.length);
  for (const hit of hits(reactionTag(), mask).reverse()) {
    if (overlapsQuoted(hit)) continue;
    const [id, emoji, present] = [group(text, hit, 0), group(text, hit, 1), group(text, hit, 2)];
    if (!UUID_RE.test(id) || !REACTION_PALETTE.includes(emoji)) continue;
    reactions.unshift({ messageId: id.toUpperCase(), emoji, present: present === "true" });
    replace(hit.index, hit.length, "");
  }

  const tagged: BotRequest[] = [];
  take(requestTag, ([kind, name, machine, content]) => {
    const n = trimWS(name!);
    const where = trimWS(machine ?? "");
    tagged.unshift(kind === "new-bot" ? { kind: "newBot", name: n, job: content!, ...(where ? { machine: where } : {}) } : { kind: "component", name: n, request: content! });
  });
  requests.push(...tagged);
  // Retired tags (sub bots were removed): still taken out of the text, each one a request, so the bot hears why nothing happened.
  const retired: BotRequest[] = [];
  take(subBotTag, ([attrs, body]) => {
    // Its task's first line, so the chat note says which work did not start.
    const task = trimWS(body?.split("\n").find((text) => text.trim()) ?? "").slice(0, 200);
    retired.unshift({ kind: "subBot", name: trimWS(attributes(attrs!).name ?? ""), ...(task ? { task } : {}) });
  });
  requests.push(...retired);
  const removals: BotRequest[] = [];
  take(removeSubBotTag, ([double, single]) => { removals.unshift({ kind: "removeSubBot", name: trimWS(double || single || "") }); });
  take(removeBotTag, ([attrs]) => {
    const found = attributes(attrs!);
    const name = trimWS(found.name ?? ""), path = trimWS(found.path ?? "");
    if (name) removals.unshift({ kind: "removeBot", name, ...(path ? { path } : {}) });
  });
  requests.push(...removals);
  const agentCommands: BotRequest[] = [];
  take(agentMessageTag, ([double, single, words]) => {
    const to = trimWS(double || single || "");
    if (to && trimWS(words ?? "")) agentCommands.unshift({ kind: "agentMessage", to, text: words! });
  });
  const agentStops: BotRequest[] = [];
  take(agentStopTag, ([double, single]) => {
    const to = trimWS(double || single || "");
    if (to) agentStops.unshift({ kind: "agentStop", to });
  });
  requests.push(...agentCommands, ...agentStops);
  take(pluginTag, ([request]) => requests.push({ kind: "plugin", request: request! }));
  take(installTag, ([source]) => requests.push({ kind: "install", source: source! }));
  const projects: BotRequest[] = [];
  take(projectTag, ([folder, machine, task]) => projects.unshift({ kind: "newProject", folder: trimWS(folder!), task: task!, ...(trimWS(machine ?? "") ? { machine: trimWS(machine!) } : {}) }));
  requests.push(...projects);
  take(noReplyTag, () => {});
  // Task cards are gone; a <task …/> line is dropped, never shown and never acted on.
  take(taskTag, () => {});
  take(folderTag, ([path]) => requests.push({ kind: "folder", path: path! }));
  const openQuestions: BotRequest[] = [];
  take(openQuestionTag, ([a, b]) => { const from = trimWS(a || b!); if (from) openQuestions.unshift({ kind: "openQuestion", from }); });
  requests.push(...openQuestions);
  const lists: BotRequest[] = [];
  take(listTag, ([kind, a, b, c, d, rawName]) => {
    const bot = trimWS(a || b!);
    const name = trimAll(rawName!);
    const id = trimWS(c || d || "");
    if (!bot || !name) return;
    lists.unshift(kind === "give" ? { kind: "giveComponent", bot, name, ...(id ? { id } : {}) } : { kind: "takeComponent", bot, name });
  });
  requests.push(...lists);
  const declined: BotRequest[] = [];
  take(declinedTag, ([a, b, reason]) => { const id = trimWS(a || b!); if (id) declined.unshift({ kind: "componentDeclined", id, reason: reason! }); });
  requests.push(...declined);

  // Decision references outside quoted HTML; one alone is the reference.
  let referenceMask = mask;
  for (const q of hits(quotedHTMLRegion(), mask).reverse()) referenceMask = referenceMask.slice(0, q.index) + " ".repeat(q.length) + referenceMask.slice(q.index + q.length);
  const references = hits(decisionReferenceTag(), referenceMask);
  let decisionReference: string | null = null;
  if (references.length === 1 && UUID_RE.test(group(text, references[0]!, 0))) decisionReference = group(text, references[0]!, 0).toUpperCase();
  for (const hit of references.reverse()) replace(hit.index, hit.length, "");

  // Several plain blocks: the last one with options is the question. Blocks that name their question are a group, in order.
  const blocks: { raw: string; found: Record<string, string>; options: Choice[] }[] = [];
  take(choicesBlock, ([raw, inner]) => {
    blocks.unshift({ raw: raw!, found: attributes(raw!), options: inner!.split("\n").map(choiceFrom).filter((choice): choice is Choice => !!choice) });
  });
  let choices: Choice[] | null = null;
  let questions: Question[] | null = null;
  if (blocks.some((block) => isGroupBlock(block.found, block.raw))) {
    questions = questionGroup(blocks.map((block) => ({ question: block.found.question ?? "", multiple: isMultiple(block.found, block.raw), options: block.options })));
    if (questions) choices = questions[0]!.options.map((option) => ({ ...option }));
  }
  if (!questions) {
    // The last block with options (an empty one leaves the one before it), as 1.x.
    choices = blocks.findLast((block) => block.options.length)?.options ?? null;
  }

  const completionSignals: CompletionSignal[] = [];
  for (const hit of hits(terminalTag(), mask).reverse()) {
    const evidence = trimAll(group(text, hit, 1));
    completionSignals.unshift({ kind: group(text, hit, 0) === "end" ? "end" : "block", evidence });
    replace(hit.index, hit.length, evidence, masked(evidence));
  }

  const { body, places } = placing(text, displays.length);
  displays.forEach((display, i) => { if (places[i] != null) display.at = places[i]!; });
  return { body, choices, requests, reactions, displays, completionSignals, decisionReference,
    ...(pluginTags.length ? { pluginTags } : {}), ...(questions ? { questions } : {}) };
}

/** The text without its markers, trimmed, and where each marker was (UTF-16 offsets); a kind whose markers do not match its count gets no places. */
function placing(text: string, count: number): { body: string; places: (number | null)[] } {
  let untrimmed = "";
  const places: number[] = [];
  for (const unit of text) {
    if (unit === MARKER) places.push(untrimmed.length);
    else untrimmed += unit;
  }
  const body = trimAll(untrimmed);
  const lead = untrimmed.length - untrimmed.replace(/^[\s\u0085]+/, "").length;
  const moved = places.map((place) => Math.min(Math.max(place - lead, 0), body.length));
  return { body, places: moved.length === count ? moved : Array<null>(count).fill(null) };
}

/** `Bot.saysNothing`: only <no-reply/> and tags that draw nothing; no words, buttons, displays or requests. */
export function saysNothing(reply: string): boolean {
  const parsed = parseReply(reply);
  return !trimAll(parsed.body) && !parsed.choices?.length && !parsed.displays.length && !parsed.requests.length;
}

/** What the chat says about a request 2.0 cannot act on yet. */
export function unsupportedRequest(request: BotRequest): string {
  switch (request.kind) {
    case "component": return `a component change ("${request.name}")`;
    case "plugin": return "a change to Botling (a plugin)";
    case "folder": return "access to another folder";
    case "install": return "installing a plugin";
    case "newBot": return `a new bot ("${request.name}")`;
    case "subBot": return `a sub bot ("${request.name}"): sub bots were removed, so nothing was made or moved`;
    case "removeSubBot": return `removing the sub bot "${request.name}": sub bots were removed`;
    case "removeBot": return `removing the bot "${request.name}"`;
    case "agentMessage": return `a message to the agent "${request.to}"`;
    case "agentStop": return `stopping the agent "${request.to}"`;
    case "newProject": return `a new project (${request.folder})`;
    case "openQuestion": return `showing ${request.from}'s open question`;
    case "giveComponent": case "takeComponent": return `changing ${request.bot}'s components`;
    case "componentDeclined": return "a component spec update";
  }
}
