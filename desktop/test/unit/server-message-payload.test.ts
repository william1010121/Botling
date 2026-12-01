import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { messageView } from "../../src/core/bot/view-functions";
import { decodeStoredMessage, encodeMessagePayload } from "../../src/server/botstore/message-codec";
import { readMessagePayload, writeMessagePayload } from "../../src/server/log/message-payload";
import { openServerStore, openWriterDb, StoreCommitError, type BatchInfo, type Db, type ServerStore } from "../../src/server/store";
import { chatLine, messageParent } from "../fixtures/message-codec";

const original = chatLine({ session: "session-a", extension: { text: '漢字😀\n"' } });
const parent = messageParent(messageView(original));
const bits = encodeMessagePayload(parent, original);
const insertParent = (db: Db) => {
  db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, ?, ?, ?)")
    .run(parent.botId, parent.msgId, parent.rev, parent.rev, JSON.stringify(parent.body));
};
const save = (db: Db) => {
  insertParent(db);
  writeMessagePayload(db, parent, bits);
};

let dir: string;
let store: ServerStore | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "botling-payload-")); });
afterEach(async () => {
  await store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function inspectPair(server: ServerStore) {
  const db = server.openReader();
  try {
    const row = db.prepare("SELECT rev, body FROM messages WHERE botId = ? AND msgId = ?").get(parent.botId, parent.msgId);
    return { row, payload: readMessagePayload(db, parent) };
  } finally {
    db.close();
  }
}

describe("private message payload storage", () => {
  it("stores one envelope, including when the residual is empty, and replaces it on replay", async () => {
    const batches: BatchInfo[] = [];
    store = await openServerStore(dir, { compaction: false, onBatch: (batch) => batches.push(batch) });
    const exactInverse = chatLine();
    const inverseBits = encodeMessagePayload(parent, exactInverse);
    expect(Object.keys(JSON.parse(inverseBits)).sort()).toEqual(["parent", "version"]);
    await store.submit((db) => {
      insertParent(db);
      writeMessagePayload(db, parent, inverseBits);
    });
    expect(decodeStoredMessage(parent, inspectPair(store).payload)).toEqual({ fidelity: "exact", record: exactInverse });
    await store.submit((db) => {
      writeMessagePayload(db, parent, bits);
      writeMessagePayload(db, parent, bits);
    });
    expect(batches.map(({ durable }) => durable)).toEqual([true, true]);
    const db = store.openReader();
    try {
      const { version, parent: parentHash, ...residual } = JSON.parse(bits);
      expect(db.prepare("SELECT version, parentHash, residual FROM message_payloads").all()).toEqual([
        { version, parentHash, residual: JSON.stringify(residual) },
      ]);
      expect(decodeStoredMessage(parent, readMessagePayload(db, parent))).toEqual({ fidelity: "exact", record: original });
    } finally {
      db.close();
    }
  });

  it("refuses autocommit, an absent parent, an invalid envelope and an out-of-date binding", async () => {
    store = await openServerStore(dir, { compaction: false });
    await expect(store.submit((db) => writeMessagePayload(db, parent, bits))).rejects.toThrow("Missing message parent");
    const stale = encodeMessagePayload({ ...parent, rev: parent.rev - 1 }, original);
    await expect(store.submit((db) => {
      insertParent(db);
      writeMessagePayload(db, parent, stale);
    })).rejects.toThrow("does not match its parent");
    expect(inspectPair(store)).toEqual({ row: undefined, payload: undefined });
    await store.submit(insertParent);
    const outside = openWriterDb(store.file);
    try {
      expect(() => writeMessagePayload(outside, parent, bits)).toThrow("require a transaction");
    } finally {
      outside.close();
    }
    await expect(store.submit((db) => writeMessagePayload(db, parent, "{}"))).rejects.toThrow("Invalid message payload");
    await expect(store.submit((db) => Reflect.apply(writeMessagePayload, undefined, [db, parent, undefined])))
      .rejects.toThrow("Missing message payload");
    await expect(store.submit((db) => {
      db.prepare("UPDATE messages SET body = ? WHERE botId = ? AND msgId = ?")
        .run("{private malformed", parent.botId, parent.msgId);
      writeMessagePayload(db, parent, bits);
    })).rejects.toThrow(/^Invalid message parent body$/);
    expect(inspectPair(store).payload).toBeUndefined();
  });

  it("enforces the composite foreign key and cascades a committed parent deletion", async () => {
    const batches: BatchInfo[] = [];
    store = await openServerStore(dir, { compaction: false, onBatch: (batch) => batches.push(batch) });
    await store.submit(save);
    await expect(store.submit((db) => {
      db.prepare("INSERT INTO message_payloads SELECT 'other-bot', msgId, version, parentHash, residual FROM message_payloads").run();
    })).rejects.toThrow(/FOREIGN KEY/);
    await store.submit((db) => {
      db.prepare("DELETE FROM messages WHERE botId = ? AND msgId = ?").run(parent.botId, parent.msgId);
    });
    expect(inspectPair(store)).toEqual({ row: undefined, payload: undefined });
    expect(batches.at(-1)).toMatchObject({ committed: true, durable: true });
  });

  it("isolates payloads for two bots with the same message ID", async () => {
    store = await openServerStore(dir, { compaction: false });
    const other = chatLine({ text: "Other bot's message", session: "session-b" });
    const otherParent = { ...messageParent(messageView(other)), botId: "B0000000-0000-4000-8000-000000000001" };
    await store.submit((db) => {
      save(db);
      db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, ?, ?, ?)")
        .run(otherParent.botId, otherParent.msgId, otherParent.rev, otherParent.rev, JSON.stringify(otherParent.body));
    });
    const reader = store.openReader();
    try {
      expect(readMessagePayload(reader, otherParent)).toBeUndefined();
      await store.submit((db) => writeMessagePayload(db, otherParent, encodeMessagePayload(otherParent, other)));
      expect(decodeStoredMessage(parent, readMessagePayload(reader, parent))).toEqual({ fidelity: "exact", record: original });
      expect(decodeStoredMessage(otherParent, readMessagePayload(reader, otherParent))).toEqual({ fidelity: "exact", record: other });
    } finally {
      reader.close();
    }
  });

  it("rejects NULL version and parent hash even when the message exists", async () => {
    store = await openServerStore(dir, { compaction: false });
    await store.submit(insertParent);
    const { version, parent: parentHash, ...residual } = JSON.parse(bits);
    const sql = "INSERT INTO message_payloads (botId, msgId, version, parentHash, residual) VALUES (?, ?, ?, ?, ?)";
    await expect(store.submit((db) => {
      db.prepare(sql).run(parent.botId, parent.msgId, null, parentHash, JSON.stringify(residual));
    })).rejects.toThrow(/NOT NULL constraint failed: message_payloads\.version/);
    await expect(store.submit((db) => {
      db.prepare(sql).run(parent.botId, parent.msgId, version, null, JSON.stringify(residual));
    })).rejects.toThrow(/NOT NULL constraint failed: message_payloads\.parentHash/);
  });

  it("rolls back a rejected command after both inserts and a failed commit after both deletions", async () => {
    let failCommit = false;
    store = await openServerStore(dir, {
      compaction: false,
      beforeCommit: () => { if (failCommit) throw new Error("injected commit failure"); },
    });
    await expect(store.submit((db) => {
      save(db);
      throw new Error("injected command failure");
    })).rejects.toThrow("injected command failure");
    expect(inspectPair(store)).toEqual({ row: undefined, payload: undefined });
    await store.submit(save);
    failCommit = true;
    await expect(store.submit((db) => {
      db.prepare("DELETE FROM messages WHERE botId = ? AND msgId = ?").run(parent.botId, parent.msgId);
      return "deleted";
    })).rejects.toBeInstanceOf(StoreCommitError);
    await store.close();
    store = await openServerStore(dir, { compaction: false });
    const restored = inspectPair(store);
    expect(restored.row).toMatchObject({ rev: parent.rev, body: JSON.stringify(parent.body) });
    expect(decodeStoredMessage(parent, restored.payload)).toEqual({ fidelity: "exact", record: original });
  });
});
