import { lstatSync, writeFileSync } from "node:fs";
import { openReaderDb } from "../src/server/store/connection";
import { readMessagePayload } from "../src/server/log/message-payload";
import { decodeStoredMessage } from "../src/server/botstore/message-codec";
import { lineContentRef } from "../src/server/content/line-content";
import { isOpenCard } from "../src/server/log/read-model";
import { MessageView } from "../src/contract/views";

function decode(value: unknown): unknown {
  return value == null ? null : JSON.parse(String(value));
}

/**
 * Take only explicitly selected bots from a full committed v3 backup. Byte files must be
 * staged separately by SHA-256. Legacy cards, settings and grants remain archived.
 */
export function exportRehearsal(file: string, selected: string[]) {
  if (!selected.length || new Set(selected).size !== selected.length || !lstatSync(file).isFile()) {
    throw new Error("Select distinct project IDs from a full v3 backup");
  }
  const db = openReaderDb(file);
  try {
    db.exec("BEGIN");
    const meta = db.prepare("SELECT value FROM meta WHERE key = ?");
    if (!meta.get("backupAt") || meta.get("conversationsOnly")) throw new Error("Expected a full v3 backup");
    const available = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type = 'table'").get(table);
    const payloads = available("message_payloads");
    const bots = db.prepare("SELECT settings, model FROM bots WHERE botId = ?");
    const statements = {
      messages: db.prepare("SELECT msgId, rev, body FROM messages WHERE botId = ? ORDER BY seq, msgId"),
      lists: db.prepare("SELECT name, body FROM lists WHERE botId = ? ORDER BY name"),
      rows: db.prepare("SELECT stream, key, body FROM rows WHERE stream = ? AND deleted = 0 ORDER BY key"),
    };
    return {
      format: "botling-v3-rehearsal-1",
      projects: selected.map((id) => {
        const bot = bots.get(id);
        if (!bot) throw new Error("Unknown project in full v3 backup");
        const settings = decode(bot.settings);
        const label = settings && typeof settings === "object" && "name" in settings ? settings.name : null;
        let waitingCount = 0;
        const messages = statements.messages.all(id).map((row) => {
          const msgId = String(row.msgId);
          const body = MessageView.parse(decode(row.body));
          const payload = payloads ? readMessagePayload(db, { botId: id, msgId }) : undefined;
          const decoded = decodeStoredMessage({ botId: id, msgId, rev: Number(row.rev), body }, payload);
          if (isOpenCard(body)) waitingCount++;
          return {
            id: msgId, role: body.role === "user" ? "user" : "worker",
            text: decoded.fidelity === "exact" ? decoded.record.text : body.text,
            archived: { view: body, payload: decode(payload) },
            attachments: (body.attachments ?? []).map(({ name, url }) => {
              const ref = lineContentRef(db, "", id, msgId, url)?.id;
              return { name, sha256: /^sha256:([a-f0-9]{64})$/.exec(ref ?? "")?.[1] ?? null };
            }),
          };
        });
        return {
          id, name: typeof label === "string" && label.trim() ? label.slice(0, 128) : id,
          waitingCount, messages,
          archived: {
            settings, model: bot.model, permissionState: "confirmation-required",
            lists: statements.lists.all(id), rows: statements.rows.all(`bot:${id}`),
          },
        };
      }),
    };
  } finally { db.close(); }
}

if (typeof require !== "undefined" && require.main === module) {
  const [backup, output, ...ids] = process.argv.slice(2);
  if (!backup || !output || !ids.length) throw new Error("Use export <v3-backup.db> <new-export.json> <bot-id> [...]");
  const bundle = exportRehearsal(backup, ids);
  writeFileSync(output, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
}
