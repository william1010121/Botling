// The backup before a schema migration (protocol v1 §7.6), kept to one copy and bounded in size:
// - a server.db up to PRE_MIGRATION_FULL_COPY_MAX_BYTES (2 GiB, wal included) is copied whole, as before;
// - a bigger one gets a small, separate "conversations" file instead (`…-conversations.db`: the `messages` and `bots`
//   tables, private payloads where available, and a `meta` that says what it is), never a second multi-GB copy;
// - only 1 pre-migration copy is kept, whichever shape it has;
// - a conversations file is not a server.db: `botlingd restore` refuses it before touching anything, and it is not
//   reported as "the newest backup" (it cannot restore the server).
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { messageView } from "../../src/core/bot/view-functions";
import type { StreamId } from "../../src/protocol";
import { decodeStoredMessage, encodeMessagePayload } from "../../src/server/botstore/message-codec";
import { appendEntries, ensureStream } from "../../src/server/log";
import { readMessagePayload, writeMessagePayload } from "../../src/server/log/message-payload";
import { newestAnyBackup } from "../../src/server/notes";
import { RestoreError, restoreBackup } from "../../src/server/restore";
import {
  isConversationsBackup, KEEP, listBackups, newestBackup, openReaderDb, openServerStore, openWriterDb, PRE_MIGRATION_FULL_COPY_MAX_BYTES, serverDbBytes,
  stampTime, takeBackup, takePreMigrationBackup, type ServerStore,
} from "../../src/server/store";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, type Migration } from "../../src/server/store/schema";
import { chatLine, messageParent } from "../fixtures/message-codec";

const dirs: string[] = [];
const stores: ServerStore[] = [];
const tempDir = (): string => { const dir = mkdtempSync(join(tmpdir(), "botling-premig-")); dirs.push(dir); return dir; };
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BOT = "bot:b1" as StreamId;
async function storeWithConversation(): Promise<ServerStore> {
  const store = await openServerStore(tempDir());
  stores.push(store);
  await store.submit((db) => {
    ensureStream(db, BOT);
    appendEntries(db, BOT, [{ kind: "message.added", body: { botId: "b1", message: { id: "m1", role: "user", text: "hello", time: new Date(0).toISOString() } } }]);
    db.prepare("INSERT OR REPLACE INTO bots (botId, head, unread, model) VALUES ('b1', 7, 2, 'sonnet')").run();
    db.prepare("INSERT OR REPLACE INTO messages (botId, msgId, rev, seq, body) VALUES ('b1', 'm1', 3, 5, '{\"text\":\"hello\"}')").run();
  });
  return store;
}
const tables = (file: string): string[] => {
  const db = openReaderDb(file);
  try { return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => String(row.name)); } finally { db.close(); }
};
const metaOf = (file: string, key: string) => {
  const db = openReaderDb(file);
  try { return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value; } finally { db.close(); }
};

describe("pre-migration backup", () => {
  it("keeps one copy and the limit is 2 GiB", () => {
    expect(KEEP["pre-migration"]).toBe(1);
    expect(PRE_MIGRATION_FULL_COPY_MAX_BYTES).toBe(2 * 1024 ** 3);
  });

  it("at or under the limit: the whole server.db", async () => {
    const store = await storeWithConversation();
    const size = serverDbBytes(store.file);
    const copy = await takePreMigrationBackup(store.file, store.backupsDir, { maxFullBytes: size });
    expect(basename(copy)).toMatch(/^server-pre-migration-\d{8}T\d{6}Z\.db$/);
    expect(isConversationsBackup(copy)).toBe(false);
    expect(tables(copy)).toContain("entries");
    expect(tables(copy)).toContain("streams");
  });

  it("over the limit: a small conversations file with messages and bots, nothing else of the server", async () => {
    const store = await storeWithConversation();
    const before = Date.now();
    const copy = await takePreMigrationBackup(store.file, store.backupsDir, { maxFullBytes: serverDbBytes(store.file) - 1 });
    expect(basename(copy)).toMatch(/^server-pre-migration-\d{8}T\d{6}Z-conversations\.db$/);
    expect(isConversationsBackup(copy)).toBe(true);
    expect(stampTime(copy)).not.toBeNull();
    expect(tables(copy)).toEqual(["bots", "message_payloads", "messages", "meta"]);
    const db = openReaderDb(copy);
    try {
      expect(db.prepare("SELECT botId, head, unread, model FROM bots WHERE botId = 'b1'").get()).toEqual({ botId: "b1", head: 7, unread: 2, model: "sonnet" });
      expect(db.prepare("SELECT rev, seq, body FROM messages WHERE botId = 'b1' AND msgId = 'm1'").get()).toEqual({ rev: 3, seq: 5, body: '{"text":"hello"}' });
      expect(db.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
    } finally { db.close(); }
    expect(metaOf(copy, "conversationsOnly")).toBe("1");
    expect(Number(metaOf(copy, "backupAt"))).toBeGreaterThanOrEqual(before - 1_000);
    expect(Number(metaOf(copy, "sourceSchemaVersion"))).toBeGreaterThan(0);
    expect(existsSync(`${copy}.partial`)).toBe(false);
    expect(statSync(copy).size).toBeLessThan(serverDbBytes(store.file));
  });

  it("a conversations backup holds a consistent copy of every message, in pages", async () => {
    const store = await storeWithConversation();
    await store.submit((db) => {
      const insert = db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, 1, ?, ?)");
      for (let i = 0; i < 2_500; i++) insert.run(`b${i % 3}`, `msg-${String(i).padStart(5, "0")}`, i, `text ${i}`);
    });
    const copy = await takePreMigrationBackup(store.file, store.backupsDir, { maxFullBytes: 0 });
    const count = (file: string) => { const db = openReaderDb(file); try { return Number(db.prepare("SELECT count(*) AS n FROM messages").get()?.n); } finally { db.close(); } };
    expect(count(copy)).toBe(count(store.file));
    expect(count(copy)).toBe(2_501);
  });

  it("copies every message payload across page boundaries in a conversations backup", async () => {
    const store = await storeWithConversation();
    const payloadCount = 2_105;
    await store.submit((db) => {
      const insert = db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, ?, ?, ?)");
      for (let i = 0; i < payloadCount; i++) {
        const id = `A0000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`;
        const record = chatLine({ id, session: `session-${i}` });
        const parent = messageParent(messageView(record));
        insert.run(parent.botId, parent.msgId, parent.rev, parent.rev, JSON.stringify(parent.body));
        writeMessagePayload(db, parent, encodeMessagePayload(parent, record));
      }
    });
    const copy = await takePreMigrationBackup(store.file, store.backupsDir, { maxFullBytes: 0 });
    const counts = (file: string) => {
      const db = openReaderDb(file);
      try {
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        return db.prepare(`
          SELECT (SELECT count(*) FROM messages) AS messages,
                 (SELECT count(*) FROM message_payloads) AS payloads
        `).get();
      } finally {
        db.close();
      }
    };
    const live = counts(store.file);
    expect(live).toEqual({ messages: payloadCount + 1, payloads: payloadCount });
    expect(counts(copy)).toEqual(live);
  });

  it("keeps 1: a newer copy of either shape replaces the older one", async () => {
    const store = await storeWithConversation();
    const at = (n: number) => new Date(Date.UTC(2026, 10, n));
    const full = await takePreMigrationBackup(store.file, store.backupsDir, { now: at(1) });
    const conv = await takePreMigrationBackup(store.file, store.backupsDir, { now: at(2), maxFullBytes: 0 });
    expect(listBackups(store.backupsDir, "pre-migration")).toEqual([conv]);
    expect(existsSync(full)).toBe(false);
    const full2 = await takePreMigrationBackup(store.file, store.backupsDir, { now: at(3) });
    expect(listBackups(store.backupsDir, "pre-migration")).toEqual([full2]);
    expect(readdirSync(store.backupsDir)).toEqual([basename(full2)]);
    // Manual and daily copies are not pre-migration copies and are left alone.
    const manual = await takeBackup(store.file, store.backupsDir, "manual", at(4));
    await takePreMigrationBackup(store.file, store.backupsDir, { now: at(5), maxFullBytes: 0 });
    expect(existsSync(manual)).toBe(true);
  });

  it("counts the -wal file in the size", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "x.db"), Buffer.alloc(1000));
    expect(serverDbBytes(join(dir, "x.db"))).toBe(1000);
    writeFileSync(join(dir, "x.db-wal"), Buffer.alloc(234));
    expect(serverDbBytes(join(dir, "x.db"))).toBe(1234);
    expect(serverDbBytes(join(dir, "missing.db"))).toBe(0);
  });

  it("a migration over the limit takes the conversations copy; under it, the whole file", async () => {
    const v2: Migration = { version: 2, description: "test column", up: (db) => db.exec("ALTER TABLE bots ADD COLUMN extra TEXT") };
    for (const [limit, conversations] of [[1, true], [PRE_MIGRATION_FULL_COPY_MAX_BYTES, false]] as const) {
      const dir = tempDir();
      const first = await openServerStore(dir, { migrations: MIGRATIONS.slice(0, 1) });
      await first.close();
      const store = await openServerStore(dir, { migrations: [...MIGRATIONS.slice(0, 1), v2], preMigrationFullCopyMaxBytes: limit });
      stores.push(store);
      const copies = listBackups(store.backupsDir, "pre-migration");
      expect(copies).toHaveLength(1);
      expect(isConversationsBackup(copies[0])).toBe(conversations);
      expect(tables(copies[0])).not.toContain("message_payloads");
      expect(store.meta("schemaVersion")).toBe("2");
    }
  });

  it("backs up a schema-17 conversation and opens it twice with migration 18 applied only once", async () => {
    const dir = tempDir();
    const options = { compaction: false, preMigrationFullCopyMaxBytes: 0 } as const;
    const prior = await openServerStore(dir, { ...options, migrations: MIGRATIONS.filter(({ version }) => version <= 17) });
    try {
      expect(prior.meta("schemaVersion")).toBe("17");
      await prior.submit((db) => {
        ensureStream(db, BOT);
        const message = { id: "m1", role: "user", text: "kept", time: new Date(0).toISOString() };
        appendEntries(db, BOT, [{ kind: "message.added", body: { botId: "b1", message } }]);
      });
    } finally {
      await prior.close();
    }
    for (const expected of [MIGRATIONS.filter(({ version }) => version > 17).map(({ version }) => version), []]) {
      const store = await openServerStore(dir, options);
      try {
        expect(store.meta("schemaVersion")).toBe(String(LATEST_SCHEMA_VERSION));
        expect(store.migrated).toEqual(expected);
        const [copy] = listBackups(store.backupsDir, "pre-migration");
        expect(tables(copy)).toEqual(["bots", "messages", "meta"]);
        expect(metaOf(copy, "sourceSchemaVersion")).toBe("17");
        const backup = openReaderDb(copy);
        const live = store.openReader();
        try {
          const sql = "SELECT botId, msgId, rev, seq, body FROM messages";
          const rows = backup.prepare(sql).all();
          expect(rows).toEqual([expect.objectContaining({ botId: "b1", msgId: "m1" })]);
          expect(live.prepare(sql).all()).toEqual(rows);
          expect(readMessagePayload(live, { botId: "b1", msgId: "m1" })).toBeUndefined();
        } finally {
          live.close();
          backup.close();
        }
      } finally {
        await store.close();
      }
    }
  });

  it("both backup shapes preserve the committed parent and payload during an uncommitted update", async () => {
    const store = await storeWithConversation();
    const record = chatLine({ session: "persisted", extension: { text: '漢字😀\n"' } });
    const parent = messageParent(messageView(record));
    await store.submit((db) => {
      db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, ?, ?, ?)")
        .run(parent.botId, parent.msgId, parent.rev, parent.rev, JSON.stringify(parent.body));
      writeMessagePayload(db, parent, encodeMessagePayload(parent, record));
    });
    const writer = openWriterDb(store.file);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const nextRecord = { ...record, text: "uncommitted", session: "uncommitted" };
      const next = { ...parent, rev: parent.rev + 1, body: messageView(nextRecord) };
      writer.prepare("UPDATE messages SET rev = ?, body = ? WHERE botId = ? AND msgId = ?")
        .run(next.rev, JSON.stringify(next.body), next.botId, next.msgId);
      writeMessagePayload(writer, next, encodeMessagePayload(next, nextRecord));
      const full = await store.backup();
      const small = await takePreMigrationBackup(store.file, store.backupsDir, { maxFullBytes: 0 });
      for (const file of [full, small]) {
        const db = openReaderDb(file);
        try {
          const row = db.prepare("SELECT rev, body FROM messages WHERE botId = ? AND msgId = ?").get(parent.botId, parent.msgId);
          expect(row).toEqual({ rev: parent.rev, body: JSON.stringify(parent.body) });
          expect(decodeStoredMessage(parent, readMessagePayload(db, parent))).toEqual({ fidelity: "exact", record });
          expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        } finally {
          db.close();
        }
      }
      await expect(restoreBackup(store.dataDir, small)).rejects.toThrow(/conversations only/);
    } finally {
      writer.exec("ROLLBACK");
      writer.close();
    }
  });

  it("restore refuses a conversations backup before it touches anything", async () => {
    const store = await storeWithConversation();
    const copy = await takePreMigrationBackup(store.file, store.backupsDir, { maxFullBytes: 0 });
    const names = readdirSync(store.backupsDir);
    await expect(restoreBackup(store.dataDir, copy)).rejects.toBeInstanceOf(RestoreError);
    await expect(restoreBackup(store.dataDir, copy)).rejects.toThrow(/conversations only/);
    // Even renamed to look like a full backup (the content says what it is).
    const renamed = join(store.dataDir, "looks-full.db");
    writeFileSync(renamed, (await import("node:fs")).readFileSync(copy));
    await expect(restoreBackup(store.dataDir, renamed)).rejects.toThrow(/conversations only/);
    expect(readdirSync(store.backupsDir)).toEqual(names); // no "kept" manual copy of the live file was made
    const db = openReaderDb(store.file);
    try { expect(db.prepare("SELECT 1 FROM streams LIMIT 1").get()).toBeTruthy(); } finally { db.close(); }
  });

  it("a conversations backup is not 'the newest backup' (it cannot restore the server)", async () => {
    const store = await storeWithConversation();
    const old = await takeBackup(store.file, store.backupsDir, "manual", new Date(Date.UTC(2026, 10, 1)));
    await takePreMigrationBackup(store.file, store.backupsDir, { now: new Date(Date.UTC(2026, 10, 5)), maxFullBytes: 0 });
    expect(newestBackup(store.backupsDir, "pre-migration")).toBeNull();
    expect(newestAnyBackup(store.backupsDir)?.path).toBe(old);
  });
});
