// An isolated server.db with the same read adapters and row writer the running server uses.
import { join } from "node:path";
import type { StreamId } from "../../src/protocol";
import { mayRunPluginServerPart } from "../../src/server/botlingd-config";
import { ensureStream } from "../../src/server/log/log-store";
import { manifestAsks, ownTableStream, putRow } from "../../src/server/replica";
import { migrate, openReaderDb, openWriterDb } from "../../src/server/store";
import { whiteboardApproval } from "../../src/server/whiteboard-approval";

export function whiteboardServer(dir: string) {
  const file = join(dir, "server.db");
  const db = openWriterDb(file);
  migrate(db);
  const stream = ownTableStream(db) as StreamId;
  db.exec("BEGIN");
  ensureStream(db, stream);
  db.exec("COMMIT");
  const reader = openReaderDb(file);
  // Keep the timestamp fixed so revoke/regrant tests require a durable identity beyond the clock.
  const grant = { tier: "write", at: 1, reads: [], requests: [], grantedBy: "user" };
  return {
    write(codeHash: string, approved: string | null, name = "botling.whiteboard", builtin = false) {
      const grantedBy = builtin ? "builtin" : "user";
      const grants = approved ? { [approved]: { ...grant, grantedBy } } : {};
      putRow(db, stream, `plugin:${name}`, { codeHash, grants, author: builtin ? "builtin" : "user", manifest: manifestAsks(["bots"]) });
    },
    options: {
      whiteboardApproval: () => whiteboardApproval(reader, stream),
      mayRunServerPart: (name: string, hash: string) => mayRunPluginServerPart(() => reader, stream, name, hash),
    },
    reader, stream,
    close() { reader.close(); db.close(); },
  };
}
