import { decodeStoredMessage, type MessageParent } from "../botstore/message-codec";
import type { Db } from "../store/sqlite";

type MessageKey = Pick<MessageParent, "botId" | "msgId">;

/** Read the private envelope in the same snapshot as its parent, then pass both to the codec. */
export function readMessagePayload(db: Db, { botId, msgId }: MessageKey): string | undefined {
  const row = db.prepare(`
    SELECT json_set(residual, '$.version', version, '$.parent', parentHash) AS envelope
    FROM message_payloads WHERE botId = ? AND msgId = ?
  `).get(botId, msgId);
  return row ? String(row.envelope) : undefined;
}

function parseParentBody(body: string): unknown {
  try { return JSON.parse(body); }
  catch { throw new Error("Invalid message parent body"); }
}

/**
 * Save a codec envelope under the actual fitted row. The writer command owns the transaction and
 * must stage any changes to the parent before this call. A backfill can bind to an unchanged row.
 */
export function writeMessagePayload(db: Db, { botId, msgId }: MessageKey, payload: string): void {
  if (!db.inTransaction) throw new Error("Message payload writes require a transaction");
  const row = db.prepare("SELECT rev, body FROM messages WHERE botId = ? AND msgId = ?").get(botId, msgId);
  if (!row) throw new Error("Missing message parent");
  const parent = { botId, msgId, rev: Number(row.rev), body: parseParentBody(String(row.body)) };
  if (decodeStoredMessage(parent, payload).fidelity !== "exact") throw new Error("Missing message payload");
  // The codec validated the envelope. Only its residual belongs in the JSON column.
  const { version, parent: parentHash, ...residual } = JSON.parse(payload);
  db.prepare(`
    INSERT INTO message_payloads (botId, msgId, version, parentHash, residual)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (botId, msgId) DO UPDATE SET
      version = excluded.version, parentHash = excluded.parentHash, residual = excluded.residual
  `).run(botId, msgId, version, parentHash, JSON.stringify(residual));
}
