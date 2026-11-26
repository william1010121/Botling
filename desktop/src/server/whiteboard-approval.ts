// A reserved reply must belong to this snapshot and this approval. Read the grant and the
// row's persistent revision in one SQLite statement, including the table incarnation after restore.
import { PluginRow } from "../protocol/table-rows";
import type { Db } from "./store";

export function whiteboardApproval(db: Db, stream: string) {
  const record = db.prepare(`SELECT rows.body, rows.rev, streams.logId
    FROM rows JOIN streams USING (stream)
    WHERE rows.stream = ? AND rows.key = 'plugin:botling.whiteboard' AND rows.deleted = 0`).get(stream);
  if (!record || typeof record.logId !== "string" || !record.logId
    || typeof record.rev !== "number" || !Number.isSafeInteger(record.rev) || record.rev < 1) return null;
  const parsed = PluginRow.safeParse(JSON.parse(String(record.body)));
  if (!parsed.success) return null;
  const { author, codeHash, grants } = parsed.data;
  if (author === "builtin" || !Object.hasOwn(grants, codeHash)) return null;
  const grant = grants[codeHash]!;
  if (grant.grantedBy !== "user" && grant.grantedBy !== "import") return null;
  return { codeHash, logId: record.logId, rowRev: record.rev };
}
