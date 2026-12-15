import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { openReaderDb } from "../src/server/store/connection";
import { readMessagePayload } from "../src/server/log/message-payload";
import { decodeStoredMessage } from "../src/server/botstore/message-codec";
import { lineContentRef } from "../src/server/content/line-content";
import { isOpenCard } from "../src/server/log/read-model";
import { MessageView } from "../src/contract/views";

function decode(value: unknown): unknown {
  return value == null ? null : JSON.parse(String(value));
}

/** The importer's cap for one attachment (core-v5/scripts/import-rehearsal.ts). */
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;

/**
 * The bytes of a line's source file as they are now, through one descriptor opened without following a link and
 * checked (an ordinary file, at most 16 MiB; CS-17); null when it is gone, a link, not an ordinary file, too large, or
 * changed size while read. A content id names the source path, not its bytes, so the sha256 comes from these bytes.
 */
function readSource(path: string): Buffer | null {
  if (!path) return null;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES) return null;
    const bytes = Buffer.alloc(stat.size);
    let at = 0;
    while (at < bytes.length) {
      const read = readSync(fd, bytes, at, bytes.length - at, at);
      if (read === 0) return null;
      at += read;
    }
    return bytes;
  } finally { closeSync(fd); }
}

/**
 * Take only explicitly selected bots from a full committed v3 backup. An attachment's sha256 is that of its source
 * file's bytes as they are now (null when the file is gone); with `assetsDir`, those bytes are also written there as
 * `<sha256 hex>` files for the importer. Legacy cards, settings and grants remain archived.
 */
export function exportRehearsal(file: string, selected: string[], { assetsDir }: { assetsDir?: string } = {}) {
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
    const sourcePath = db.prepare("SELECT path FROM content WHERE id = ?");
    const written = new Set<string>();
    const attachmentHash = (botId: string, msgId: string, url: string): string | null => {
      const ref = lineContentRef(db, "", botId, msgId, url);
      if (!ref) return null;
      const path = sourcePath.get(ref.id)?.path;
      const bytes = typeof path === "string" ? readSource(path) : null;
      if (!bytes) return null;
      const hex = createHash("sha256").update(bytes).digest("hex");
      if (assetsDir && !written.has(hex)) {
        try {
          writeFileSync(join(assetsDir, hex), bytes, { flag: "wx", mode: 0o600 });
        } catch (error) {
          // A file of that name left by an earlier export: the importer checks every file's hash anyway.
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        written.add(hex);
      }
      return hex;
    };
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
            attachments: (body.attachments ?? []).map(({ name, url }) => ({ name, sha256: attachmentHash(id, msgId, url) })),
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
  const args = process.argv.slice(2);
  const assetsAt = args.indexOf("--assets");
  const assetsDir = assetsAt >= 0 ? args.splice(assetsAt, 2)[1] : undefined;
  const [backup, output, ...ids] = args;
  if (!backup || !output || !ids.length || (assetsAt >= 0 && !assetsDir)) {
    throw new Error("Use export [--assets <dir>] <v3-backup.db> <new-export.json> <bot-id> [...]");
  }
  const bundle = exportRehearsal(backup, ids, { assetsDir });
  writeFileSync(output, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
}
