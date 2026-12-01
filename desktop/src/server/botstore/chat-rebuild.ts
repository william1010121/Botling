// DEC-1: compare one committed snapshot before Core's startup repairs. Nothing from this
// probe is installed in Core, published, written back, or used as card authority.
import { z } from "zod";
import type { MessageView } from "../../contract/views";
import { HISTORY_LIMIT, fromSwiftDate, isChatRecord, type ChatRecord } from "../../core/store/records";
import { canonicalJson } from "../../protocol/entries";
import { cutNote } from "../effects/fit";
import { readRecentMessageRemovalBodies } from "../log/log-store";
import type { Db } from "../store/sqlite";
import { decodeStoredMessage, type MessageParent } from "./message-codec";

const VIEW_TEXT_LIMIT = 400_000; // The pre-fit slice in core/bot/view-functions.ts.
const ROW_AUDIT_LIMIT = 2 * HISTORY_LIMIT; // Allow room for old tombstones without walking an oversized cache.

function emptyCounts() {
  return {
    bots: 0, messages: 0, rows: 0, candidates: 0, matchedRecords: 0,
    viewOnly: 0, invalidParent: 0, invalidPayload: 0, invalidRow: 0, oversizedRowSlices: 0,
    messageOnly: 0, rowOnly: 0, removedRows: 0, tombstones: 0, tombstoneConflicts: 0, outsideMessageTail: 0,
    duplicateRows: 0, sequenceTies: 0, reordered: 0, recordMismatch: 0, viewMismatch: 0,
    fulltextRecovered: 0, fulltextStale: 0, fulltextConflict: 0, unresolvedTextCut: 0, textAtViewLimit: 0, preFitTextLoss: 0,
  };
}
type Counts = ReturnType<typeof emptyCounts>;

// Payload resolution lives on the same reader as its parent. C24d owns the table and its
// envelope storage. Missing payloads yield views, including when fulltext supplies a suffix.
type PayloadReader = (db: Db, parent: MessageParent) => string | null | undefined;

// Carry stored JSON only. This audit does not interpret optional ChatRecord fields, whose
// types (including action and routing fields) a future Core reader must validate at use.
interface ShadowRow { key: string; rev: number; body: string }

interface LegacyRow { seq: number; record: ChatRecord }

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function legacyRow(body: unknown, key: string): LegacyRow | undefined {
  const wrapper = parseJson(body);
  if (!wrapper || typeof wrapper !== "object" || !("record" in wrapper) || !("seq" in wrapper)) return;
  const { seq, record } = wrapper;
  if (!positiveInt(seq) || !isChatRecord(record)) return;
  const suffix = key.slice(record.id.length);
  if (!key.startsWith(record.id) || (suffix && !/^\0(?:[2-9]|[1-9][0-9]+)$/.test(suffix))) return;
  return { seq, record };
}

// Keep the stored evidence compatible with older rows that may not satisfy today's wire ID constraints.
const removalBody = z.object({ botId: z.string(), messageId: z.string() });

function removedInRecentLog(db: Db, botId: string): Set<string> {
  // message.removed has no object-key index. Only inspect a bounded recent log slice,
  // and keep a row without retained removal evidence in the unresolved row-only count.
  const removed = new Set<string>();
  for (const body of readRecentMessageRemovalBodies(db, `bot:${botId}`, HISTORY_LIMIT)) {
    const parsed = removalBody.safeParse(parseJson(body));
    if (parsed.success && parsed.data.botId === botId) removed.add(parsed.data.messageId);
  }
  return removed;
}

function cutPrefix(text: string): number {
  const at = text.lastIndexOf("\n\n… (");
  if (at < 0) return -1;
  const note = text.slice(at);
  // Recognize the actual fit marker. A literal suffix can look the same, so the marker
  // alone only indicates a possible cut. The revision and exact omitted length corroborate it.
  const omitted = Number(/^\n\n… \(([1-9][0-9]{0,5}) /.exec(note)?.[1]);
  return note === cutNote(omitted) ? at : -1;
}

function viewText(db: Db, parent: MessageParent, view: MessageView, counts: Counts): string {
  const at = cutPrefix(view.text);
  const full = db.prepare("SELECT seq, text FROM fulltext WHERE stream = ? AND key = ?")
    .get(`bot:${parent.botId}`, parent.msgId);
  if (full && full.seq !== parent.rev) counts.fulltextStale++;
  else if (full) {
    const text = full.text;
    if (typeof text === "string" && text.length <= VIEW_TEXT_LIMIT && at >= 0 && text.length > at
        && text.startsWith(view.text.slice(0, at)) && view.text.slice(at) === cutNote(text.length - at)) {
      counts.fulltextRecovered++;
      return text;
    }
    counts.fulltextConflict++;
  }
  if (at >= 0) counts.unresolvedTextCut++;
  return view.text;
}

function compareView(db: Db, parent: MessageParent, view: MessageView, old: ChatRecord | undefined, counts: Counts) {
  const text = viewText(db, parent, view, counts);
  if (text.length === VIEW_TEXT_LIMIT) counts.textAtViewLimit++;
  if (!old) return;
  // Compare only fields with a stable interpretation here. Live decorations and all
  // unproven originals remain covered by viewOnly, regardless of this comparison.
  const at = cutPrefix(text);
  const fittedPrefix = text === view.text && at >= 0
    && old.text.length >= at && old.text.startsWith(text.slice(0, at))
    && text.slice(at) === cutNote(Math.min(old.text.length, VIEW_TEXT_LIMIT) - at);
  const preFitLoss = old.text.length > VIEW_TEXT_LIMIT
    && (text === old.text.slice(0, VIEW_TEXT_LIMIT) || fittedPrefix);
  if (preFitLoss) counts.preFitTextLoss++;
  if (old.role !== view.role || new Date(fromSwiftDate(old.date)).toJSON() !== view.time
      || (old.text !== text && !preFitLoss && !fittedPrefix)) counts.viewMismatch++;
}

/** Read and compare one bot within the caller's consistent read transaction. */
export function rebuildChatTail(db: Db, botId: string, readPayload?: PayloadReader) {
  if (!db.inTransaction) throw new Error("Chat rebuild requires a read snapshot");
  const counts = emptyCounts();
  counts.bots = 1;
  const candidates: ShadowRow[] = [];
  const tail = db.prepare(`
    SELECT msgId, seq, rev, body FROM messages WHERE botId = ?
    ORDER BY seq DESC, msgId DESC LIMIT ?
  `).all(botId, HISTORY_LIMIT + 1);
  const messages = tail.slice(0, HISTORY_LIMIT).reverse();
  counts.messages = messages.length;
  for (let index = 1; index < tail.length; index++) {
    if (tail[index].seq === tail[index - 1].seq) counts.sequenceTies++;
  }

  const source = db.prepare("SELECT key, body, deleted FROM rows WHERE stream = ? ORDER BY key LIMIT ?")
    .all(`chat:${botId}`, ROW_AUDIT_LIMIT + 1);
  counts.rows = Math.min(source.length, ROW_AUDIT_LIMIT);
  if (source.length > ROW_AUDIT_LIMIT) {
    // An incomplete cache comparison cannot establish absence, order, or tombstone safety.
    counts.oversizedRowSlices++;
    return { candidates, counts };
  }

  const byId = new Map<string, LegacyRow>();
  const oldOrder: LegacyRow[] = [];
  const tombstones = new Set<string>();
  for (const row of source) {
    const key = String(row.key);
    if (row.deleted !== 0) {
      counts.tombstones++;
      tombstones.add(key);
      continue;
    }
    const old = legacyRow(row.body, key);
    if (!old) {
      counts.invalidRow++;
      continue;
    }
    oldOrder.push(old);
    if (key !== old.record.id) counts.duplicateRows++;
    else byId.set(key, old);
  }

  const tailIds = new Set(messages.map(({ msgId }) => String(msgId)));
  const exists = db.prepare("SELECT 1 FROM messages WHERE botId = ? AND msgId = ?");
  let removed: Set<string> | undefined;
  for (const id of tombstones) {
    if (exists.get(botId, id)) counts.tombstoneConflicts++;
  }
  for (const id of byId.keys()) {
    if (tailIds.has(id)) continue;
    if (exists.get(botId, id)) counts.outsideMessageTail++;
    else if ((removed ??= removedInRecentLog(db, botId)).has(id)) counts.removedRows++;
    else counts.rowOnly++;
  }

  // Different sequence numbering is normal. Only compare relative order for IDs in both
  // tails. Compare primary rows; duplicate IDs are already an independent conflict.
  oldOrder.sort((a, b) => a.seq - b.seq);
  for (let index = 1; index < oldOrder.length; index++) {
    if (oldOrder[index].seq === oldOrder[index - 1].seq) counts.sequenceTies++;
  }
  const commonOldIds = oldOrder.filter((row) => byId.get(row.record.id) === row && tailIds.has(row.record.id))
    .map(({ record }) => record.id);
  const commonNewIds = messages.map(({ msgId }) => String(msgId)).filter((id) => byId.has(id));
  counts.reordered = commonNewIds.filter((id, index) => id !== commonOldIds[index]).length;

  for (const { msgId, seq, rev, body } of messages) {
    const id = String(msgId);
    const old = byId.get(id)?.record;
    if (!old && !tombstones.has(id)) counts.messageOnly++;
    if (!positiveInt(seq) || !positiveInt(rev) || rev < seq) {
      counts.invalidParent++;
      continue;
    }
    const parent = { botId, msgId: id, rev, body: parseJson(body) };
    let view: MessageView;
    try {
      const decoded = decodeStoredMessage(parent);
      if (decoded.fidelity !== "view-only") throw new Error("Unexpected payload");
      view = decoded.view;
    } catch {
      counts.invalidParent++;
      continue;
    }

    const payload = readPayload?.(db, parent);
    if (payload == null) {
      counts.viewOnly++;
      compareView(db, parent, view, old, counts);
      continue;
    }

    let recordJson: string;
    try {
      const decoded = decodeStoredMessage(parent, payload);
      if (decoded.fidelity !== "exact") throw new Error("Missing payload");
      recordJson = canonicalJson(decoded.record);
    } catch {
      counts.invalidPayload++;
      continue;
    }
    if (!tombstones.has(id)) {
      candidates.push({ key: id, rev, body: `{"seq":${seq},"record":${recordJson}}` });
    }
    if (old) {
      try {
        if (recordJson === canonicalJson(old)) counts.matchedRecords++;
        else counts.recordMismatch++;
      } catch {
        counts.invalidRow++;
      }
    }
  }
  counts.candidates = candidates.length;
  return { candidates, counts };
}

// Seek directly to the next bot/stream in each index. A DISTINCT over messages can
// scan the history index, and bots alone would miss one-sided compatibility data.
function chatBotIds(db: Db): string[] {
  const bots = new Set<string>();
  const nextBot = db.prepare("SELECT botId FROM messages WHERE botId > ? ORDER BY botId LIMIT 1");
  let messageBot = db.prepare("SELECT botId FROM messages ORDER BY botId LIMIT 1").get();
  while (messageBot) {
    const id = String(messageBot.botId);
    bots.add(id);
    messageBot = nextBot.get(id);
  }
  const firstChat = db.prepare("SELECT stream FROM rows WHERE stream >= 'chat:' AND stream < 'chat;' ORDER BY stream LIMIT 1");
  const nextChat = db.prepare("SELECT stream FROM rows WHERE stream > ? AND stream < 'chat;' ORDER BY stream LIMIT 1");
  let rowBot = firstChat.get();
  while (rowBot) {
    const stream = String(rowBot.stream);
    bots.add(stream.slice("chat:".length));
    rowBot = nextChat.get(stream);
  }
  return [...bots].sort();
}

/** Aggregate only counts. Each bot's shadow rows are released before reading the next bot. */
export function inspectChatRebuild(openReader: () => Db, readPayload?: PayloadReader): Counts {
  const db = openReader();
  try {
    db.exec("BEGIN");
    const totals = emptyCounts();
    const keys = Object.keys(totals) as Array<keyof Counts>;
    for (const botId of chatBotIds(db)) {
      const { counts } = rebuildChatTail(db, botId, readPayload);
      for (const key of keys) totals[key] += counts[key];
    }
    return totals;
  } finally {
    // Closing the dedicated read-only connection ends the snapshot even on a failure.
    db.close();
  }
}
