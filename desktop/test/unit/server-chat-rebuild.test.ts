import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { messageView } from "../../src/core/bot/view-functions";
import { HISTORY_LIMIT, type ChatRecord } from "../../src/core/store/records";
import { inspectChatRebuild, rebuildChatTail } from "../../src/server/botstore/chat-rebuild";
import { encodeMessagePayload } from "../../src/server/botstore/message-codec";
import { cutNote, fitBody } from "../../src/server/effects/fit";
import { ensureBot } from "../../src/server/effects/log-ops";
import { appendEntries } from "../../src/server/log/log-store";
import { MIGRATIONS, migrate } from "../../src/server/store/schema";
import { openDb, type Db } from "../../src/server/store/sqlite";

const id = (n: number) => `C24C0000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const bot = id(9001);
const anotherBot = id(9002);
const record = (n: number, fields: Partial<ChatRecord> = {}): ChatRecord => ({
  id: id(n), text: `Example ${n}`, role: "bot", date: 10, ...fields,
});

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture(oldSchema = false) {
  const dir = mkdtempSync(join(tmpdir(), "chat-rebuild-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "chat.db");
  const db = openDb(file);
  cleanup.push(() => db.close());
  db.pragma("journal_mode = WAL");
  migrate(db, oldSchema ? MIGRATIONS.filter(({ version }) => version <= 3) : MIGRATIONS);
  const openReader = () => openDb(file, { readOnly: true });
  return { db, openReader };
}

function putMessage(db: Db, line: ChatRecord, seq: number, botId = bot, rev = seq, body: unknown = messageView(line)) {
  db.prepare("INSERT INTO messages (botId, msgId, seq, rev, body) VALUES (?, ?, ?, ?, ?)")
    .run(botId, line.id, seq, rev, JSON.stringify(body));
}

function putRow(db: Db, line: ChatRecord, seq: number, botId = bot, key = line.id) {
  db.prepare("INSERT INTO rows (stream, key, rev, body) VALUES (?, ?, 1, ?)")
    .run(`chat:${botId}`, key, JSON.stringify({ seq, record: line }));
}

function snapshot<T>(openReader: () => Db, read: (db: Db) => T): T {
  const db = openReader();
  try {
    db.exec("BEGIN");
    return read(db);
  } finally {
    db.close();
  }
}

describe("DEC-1 restart shadow rebuild", () => {
  it("builds exactly the newest 500 per bot in message order, without touching committed rows", () => {
    const { db, openReader } = fixture();
    const payloads = new Map<string, string>();
    const put = (line: ChatRecord, seq: number, botId: string, inCache = true) => {
      const rev = seq + 2_000;
      putMessage(db, line, seq, botId, rev);
      if (inCache) putRow(db, line, seq + 10, botId);
      payloads.set(`${botId}/${line.id}`, encodeMessagePayload({ botId, msgId: line.id, rev, body: messageView(line) }, line));
    };
    for (let seq = 1; seq <= HISTORY_LIMIT + 2; seq++) put(record(seq), seq, bot, seq > 2);
    // Keep private data, explicit null and key order independent of canonical JSON.
    const rich = record(3, {
      text: "繁體中文 😀\n\t\"",
      choices: [{ id: "private-option-id", label: "Hold", recommended: false }],
      pendingAnswer: { chosen: 0, to: "another bot" },
      replyTo: id(2),
      attachments: [{ url: "https://example.invalid/image.png", kind: "image" }],
      state: "streaming",
      chartOverlay: { status: "ready", model: "m", updatedAt: 1, sourceHash: "h", charts: [] },
      customExtension: null,
    });
    put(rich, 1, anotherBot);
    put(record(4_000), 1, id(9_003), false);

    const readPayload: NonNullable<Parameters<typeof rebuildChatTail>[2]> =
      (_db, { botId, msgId }) => payloads.get(`${botId}/${msgId}`);
    const contents = () => ["rows", "messages", "entries", "cards", "fulltext"].map((table) =>
      db.prepare(`SELECT * FROM ${table}`).all());
    const before = contents();
    const audit = () => snapshot(openReader, (reader) => rebuildChatTail(reader, bot, readPayload));
    const first = audit();
    expect(first.candidates.map(({ key }) => key)).toEqual(Array.from({ length: HISTORY_LIMIT }, (_, i) => id(i + 3)));
    expect(first.candidates[0]).toMatchObject({ key: id(3), rev: 2_003 });
    expect(JSON.parse(first.candidates[0].body)).toEqual({ seq: 3, record: record(3) });
    expect(first.counts).toMatchObject({ candidates: HISTORY_LIMIT, matchedRecords: HISTORY_LIMIT, reordered: 0 });
    expect(audit()).toEqual(first);

    const second = snapshot(openReader, (reader) => rebuildChatTail(reader, anotherBot, readPayload));
    expect(JSON.parse(second.candidates[0].body)).toEqual({ seq: 1, record: rich });
    expect(inspectChatRebuild(openReader, readPayload)).toMatchObject({
      bots: 3, candidates: HISTORY_LIMIT + 2, matchedRecords: HISTORY_LIMIT + 1, messageOnly: 1,
    });
    expect(contents()).toEqual(before);
  });

  it.each([
    { name: "inside the tail", size: 3, first: 1 },
    { name: "across the 500-row boundary", size: HISTORY_LIMIT + 1, first: 2 },
  ])("counts and orders a message sequence tie $name", ({ size, first }) => {
    const { db, openReader } = fixture();
    // Insert in descending ID order. The first two IDs share the oldest sequence.
    for (let n = size; n >= 1; n--) putMessage(db, record(n), Math.max(1, n - 1));
    const audit = () => snapshot(openReader, (reader) => rebuildChatTail(reader, bot, (_db, parent) =>
      encodeMessagePayload(parent, record(Number(parent.msgId.slice(-12))))));
    const result = audit();
    expect(result.counts.sequenceTies).toBe(1);
    expect(result.candidates.map(({ key }) => key)).toEqual(
      Array.from({ length: size - first + 1 }, (_, index) => id(first + index)),
    );
    expect(audit()).toEqual(result);
  });

  it("keeps old-schema queued and approval views out of Core rows across reopen", () => {
    const { db, openReader } = fixture(true);
    const held = record(1, {
      choices: [{ label: "Proceed", recommended: false, action: "allowOnce" }],
      pendingAnswer: { chosen: 0, to: "other bot" }, permissionTool: "Shell",
    });
    putMessage(db, held, 1, bot, 1, { ...messageView(held), queued: true, chosen: 0 });
    putRow(db, held, 1);
    db.close();

    const audit = () => snapshot(openReader, (reader) => rebuildChatTail(reader, bot));
    const first = audit();
    expect(first).toMatchObject({ candidates: [], counts: { messages: 1, rows: 1, viewOnly: 1, viewMismatch: 0 } });
    expect(audit()).toEqual(first);
    expect(inspectChatRebuild(openReader)).toEqual(first.counts);
  });

  it("distinguishes reordering, duplicate cache records, removed IDs, tombstones and row-only IDs", () => {
    const { db, openReader } = fixture();
    db.exec("BEGIN");
    const stream = ensureBot(db, bot);
    const gone = record(5);
    const compacted = record(6);
    appendEntries(db, stream, [
      { kind: "message.removed", body: { botId: bot, messageId: compacted.id } },
      { kind: "message.removed", body: { botId: bot, messageId: gone.id } },
    ]);
    db.prepare("DELETE FROM entries WHERE stream = ? AND seq = 1").run(stream);
    db.exec("COMMIT");
    for (const seq of [1, 2, 3, 4]) putMessage(db, record(seq), seq);
    putRow(db, record(2), 1);
    putRow(db, record(1), 2);
    putRow(db, record(1), 2, bot, id(1) + "\0" + "2");
    putRow(db, gone, 3);
    putRow(db, compacted, 4);
    putRow(db, record(50), 1, anotherBot); // Compatibility-only bot.
    db.prepare("INSERT INTO rows (stream, key, rev, deleted) VALUES (?, ?, 1, 1)").run(`chat:${bot}`, id(3));

    const result = snapshot(openReader, (reader) => rebuildChatTail(reader, bot, (_reader, parent) =>
      encodeMessagePayload(parent, record(Number(parent.msgId.slice(-12))))));
    expect(result.candidates.map(({ key }) => key)).toEqual([id(1), id(2), id(4)]);
    expect(result.counts).toMatchObject({
      reordered: 2, sequenceTies: 1, duplicateRows: 1, removedRows: 1, rowOnly: 1,
      messageOnly: 1, tombstones: 1, tombstoneConflicts: 1, invalidRow: 0,
    });
    expect(inspectChatRebuild(openReader)).toMatchObject({ bots: 2, rowOnly: 2, removedRows: 1 });
  });

  it("ignores a removal for a different bot even when it is in this bot's log", () => {
    const { db, openReader } = fixture();
    putRow(db, record(1), 1);
    db.exec("BEGIN");
    const stream = ensureBot(db, bot);
    appendEntries(db, stream, [
      { kind: "message.removed", body: { botId: bot, messageId: id(1) } },
    ]);
    // The normal writer rejects a foreign bot. Simulate a mismatched body already on disk.
    db.prepare("UPDATE entries SET body = ? WHERE stream = ? AND seq = 1")
      .run(JSON.stringify({ botId: anotherBot, messageId: id(1) }), stream);
    db.exec("COMMIT");
    expect(inspectChatRebuild(openReader)).toMatchObject({ rowOnly: 1, removedRows: 0 });
  });

  it("counts older live messages outside the bounded tail separately from absent messages", () => {
    const { db, openReader } = fixture();
    for (let seq = 1; seq <= HISTORY_LIMIT + 1; seq++) putMessage(db, record(seq), seq);
    putRow(db, record(1), 1);
    expect(inspectChatRebuild(openReader)).toMatchObject({
      messages: HISTORY_LIMIT, viewOnly: HISTORY_LIMIT, outsideMessageTail: 1, rowOnly: 0, messageOnly: HISTORY_LIMIT,
    });
  });

  it("checks fulltext revision, fitted prefix and omitted count, while keeping view-only rows out of Core", () => {
    const { db, openReader } = fixture();
    const capped = `字😀\n"`.repeat(90_000);
    const full = capped.slice(0, 400_000);
    const putFulltext = db.prepare("INSERT INTO fulltext (stream, key, seq, text) VALUES (?, ?, ?, ?)");
    const logs = `bot:${bot}`;
    for (let seq = 1; seq <= 5; seq++) {
      const line = record(seq, { text: capped });
      const fitted = fitBody("message.added", { botId: bot, message: messageView(line) });
      expect(fitted.dropped).toBe(false);
      expect(fitted.full).toBe(full);
      putMessage(db, line, seq, bot, 9 + seq, fitted.body.message);
      putRow(db, line, seq);
    }
    putFulltext.run(logs, id(1), 10, full);
    putFulltext.run(logs, id(2), 2, full); // Older revision, even though the bytes agree.
    putFulltext.run(logs, id(3), 12, full + "x"); // Right prefix, wrong size.
    putFulltext.run(logs, id(4), 13, "x" + full.slice(1)); // Right size, wrong prefix.
    putFulltext.run(logs, `turn:${id(5)}`, 14, full); // Independent turn checkpoint.
    putMessage(db, record(6, { text: "newer compact text", state: "done" }), 6, bot, 16);
    putRow(db, record(6, { text: "older different text", state: "done" }), 6);
    putFulltext.run(logs, id(6), 6, full);

    const result = snapshot(openReader, (reader) => rebuildChatTail(reader, bot));
    expect(result.candidates).toEqual([]);
    expect(result.counts).toMatchObject({
      viewOnly: 6, viewMismatch: 1, fulltextRecovered: 1, fulltextStale: 2, fulltextConflict: 2,
      unresolvedTextCut: 4, textAtViewLimit: 1, preFitTextLoss: 5,
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM fulltext").get()?.n).toBe(6);
  });

  const prefix = "fitted prefix";
  it.each([
    { name: "a wrong omitted count within the cap", shown: prefix + cutNote(3), full: prefix + "1234", unresolved: 1 },
    { name: "text over the cap with the right omitted count", shown: prefix + cutNote(400_001 - prefix.length),
      full: prefix.padEnd(400_001, "字"), unresolved: 1 },
    { name: "fulltext shorter than the prefix", shown: prefix + cutNote(3), full: prefix.slice(0, -1), unresolved: 1 },
    { name: "a literal marker with an impossible count", shown: prefix + cutNote(0), full: prefix, unresolved: 0 },
  ])("refuses $name with a matching revision", ({ shown, full, unresolved }) => {
    const { db, openReader } = fixture();
    putMessage(db, record(1, { text: shown }), 1);
    db.prepare("INSERT INTO fulltext (stream, key, seq, text) VALUES (?, ?, 1, ?)").run(`bot:${bot}`, id(1), full);
    expect(inspectChatRebuild(openReader)).toMatchObject({
      viewOnly: 1, candidates: 0, fulltextRecovered: 0, fulltextConflict: 1, unresolvedTextCut: unresolved,
    });
  });

  it.each([
    { name: "role only", fields: { role: "user" } as const },
    { name: "time only", fields: { date: 20 } },
  ])("reports a view mismatch for $name", ({ fields }) => {
    const { db, openReader } = fixture();
    putMessage(db, record(1), 1);
    putRow(db, record(1, fields), 1);
    expect(inspectChatRebuild(openReader)).toMatchObject({ viewOnly: 1, viewMismatch: 1 });
  });

  it.each([0, -1])("rejects nonpositive insertion and cache sequences (%i) with a valid message revision", (seq) => {
    const { db, openReader } = fixture();
    putMessage(db, record(1), seq, bot, 1);
    putRow(db, record(1), seq);
    expect(inspectChatRebuild(openReader)).toMatchObject({ invalidParent: 1, invalidRow: 1, viewOnly: 0 });
  });

  it.each([0, -1, 1.5])("rejects an invalid revision (%s)", (rev) => {
    const { db, openReader } = fixture();
    putMessage(db, record(1), 1, bot, rev);
    expect(inspectChatRebuild(openReader)).toMatchObject({ invalidParent: 1, viewOnly: 0, candidates: 0 });
  });

  it.each([
    { name: "missing ID", key: id(1), line: { ...record(1), id: undefined } },
    { name: "missing role", key: id(1), line: { ...record(1), role: undefined } },
    { name: "wrong key", key: id(2), line: record(1) },
    { name: "bad duplicate suffix", key: id(1) + "\0" + "01", line: record(1) },
  ])("counts an invalid cache row with $name", ({ key, line }) => {
    const { db, openReader } = fixture();
    putMessage(db, record(1), 1);
    db.prepare("INSERT INTO rows (stream, key, rev, body) VALUES (?, ?, 1, ?)")
      .run(`chat:${bot}`, key, JSON.stringify({ seq: 1, record: line }));
    expect(inspectChatRebuild(openReader)).toMatchObject({ invalidRow: 1, duplicateRows: 0, messageOnly: 1 });
  });

  it("requires a caller-owned snapshot for a per-bot read", () => {
    const { db, openReader } = fixture();
    putMessage(db, record(1), 1);
    const reader = openReader();
    try {
      expect(() => rebuildChatTail(reader, bot)).toThrow("Chat rebuild requires a read snapshot");
    } finally {
      reader.close();
    }
  });

  it("counts malformed parents and payloads without exposing raw diagnostics, and compares own key presence", () => {
    const { db, openReader } = fixture();
    const privateText = "never print this chat content";
    putMessage(db, record(1), 1, bot, 1, { ...messageView(record(1)), id: id(100) });
    putMessage(db, record(2, { text: privateText }), 2);
    putMessage(db, record(3), 3, bot, 5);
    putMessage(db, record(4), 4);
    putMessage(db, record(5), 5, bot, 4); // Revision cannot predate insertion.
    putRow(db, record(4), 4);
    db.prepare("INSERT INTO rows (stream, key, rev, body) VALUES (?, ?, 1, ?)").run(`chat:${bot}`, id(5), privateText);
    const counts = inspectChatRebuild(openReader, (_reader, parent) => {
      if (parent.msgId === id(2)) return privateText;
      if (parent.msgId === id(3)) return encodeMessagePayload({ ...parent, rev: 3 }, record(3));
      return encodeMessagePayload(parent, record(4, { extension: null }));
    });
    expect(counts).toMatchObject({ invalidParent: 2, invalidPayload: 2, invalidRow: 1, candidates: 1, recordMismatch: 1 });
    expect(JSON.stringify(counts)).not.toContain(privateText);
  });

  it("bounds oversized compatibility slices and doesn't approve a partial comparison", () => {
    const { db, openReader } = fixture();
    for (let seq = 1; seq <= 2 * HISTORY_LIMIT + 1; seq++) putRow(db, record(seq), seq);
    putMessage(db, record(1), 1);
    const result = snapshot(openReader, (reader) => rebuildChatTail(reader, bot, (_db, parent) =>
      encodeMessagePayload(parent, record(1))));
    expect(result.candidates).toEqual([]);
    expect(result.counts).toMatchObject({ oversizedRowSlices: 1, rows: 2 * HISTORY_LIMIT, messages: 1 });
  });

  it("reads later bots at the same committed point, and releases the read transaction on failure", () => {
    const { db, openReader } = fixture();
    putMessage(db, record(1), 1);
    putMessage(db, record(1), 1, anotherBot);
    putRow(db, record(1), 1, anotherBot);
    const readers: Db[] = [];
    const readerForAudit = () => {
      const reader = openReader();
      readers.push(reader);
      return reader;
    };
    const counts = inspectChatRebuild(readerForAudit, (_reader, parent) => {
      if (parent.botId === bot) db.prepare("DELETE FROM rows").run();
      return encodeMessagePayload(parent, record(1));
    });
    expect(counts).toMatchObject({ matchedRecords: 1, messageOnly: 1 });
    expect(inspectChatRebuild(openReader)).toMatchObject({ rows: 0, messageOnly: 2 });
    expect(() => inspectChatRebuild(readerForAudit, () => { throw new Error("payload read failed"); })).toThrow();
    expect(readers.map(({ isOpen }) => isOpen)).toEqual([false, false]);
  });
});
