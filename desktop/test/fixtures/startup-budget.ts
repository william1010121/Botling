// Standalone synthetic fixture generator, bundled and run by scripts/measure-startup.mjs.
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { messageView } from "../../src/core/bot/view-functions";
import { HISTORY_LIMIT, toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { ensureBot } from "../../src/server/effects/log-ops";
import { appendEntries, type AppendItem } from "../../src/server/log/log-store";
import { migrate } from "../../src/server/store/schema";
import { openDb } from "../../src/server/store/sqlite";

const BOT_COUNT = 50; // Main, Maintainer, and 48 project bots.
const HISTORY_PER_BOT = 2_000;
const EPOCH = Date.UTC(2026, 0, 1);
const id = (n: number) => `B1000000-0000-4000-8000-${n.toString(16).toUpperCase().padStart(12, "0")}`;

function record(bot: number, line: number): ChatRecord {
  const role = line % 2 === 0 ? "user" : "bot";
  const paragraph = role === "user"
    ? "請比較這一輪的結果。 Keep the earlier constraints and check the latest run against the expected output.\n"
    : "The latest run reproduced the same result. The log includes the input, the observed output, and the remaining check.\n";
  return {
    id: id((bot + 1) * HISTORY_PER_BOT + line),
    role,
    text: `Project ${bot}, message ${line}\n\n${paragraph.repeat(line % 4 === 0 ? 4 : 16)}`,
    date: toSwiftDate(EPOCH + line * 60_000),
    ...(role === "bot" ? { state: "done", engine: "claude" } : {}),
  };
}

const dataDir = process.argv[2]; // Always a new child of the harness's private temp directory.
mkdirSync(dataDir, { mode: 0o700 });
const projects = Array.from({ length: BOT_COUNT - 2 }, (_, index) => {
  const botId = id(index + 3);
  const workspace = join(dataDir, "bots", botId);
  mkdirSync(workspace, { recursive: true });
  return { id: botId, name: `Fixture project ${index + 1}`, folder: pathToFileURL(workspace).href, avatar: "circle" };
});
writeFileSync(join(dataDir, "projects.json"), JSON.stringify(projects), { flag: "wx" });

const dbPath = join(dataDir, "server.db");
const db = openDb(dbPath);
try {
  migrate(db);
  const putMeta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
  putMeta.run("serverId", "srv-b10-fixture");
  putMeta.run("ids.main", id(1));
  putMeta.run("ids.maintainer", id(2));
  const putRow = db.prepare("INSERT INTO rows (stream, key, rev, body) VALUES (?, ?, ?, ?)");
  for (let bot = 1; bot <= BOT_COUNT; bot++) {
    const botId = id(bot);
    db.exec("BEGIN IMMEDIATE");
    const botStream = ensureBot(db, botId);
    const entries: AppendItem[] = [];
    for (let line = 1; line <= HISTORY_PER_BOT; line++) {
      const chat = record(bot, line);
      entries.push({ kind: "message.added", body: { botId, message: messageView(chat) } });
      if (line > HISTORY_PER_BOT - HISTORY_LIMIT) {
        putRow.run(`chat:${botId}`, chat.id, 1, JSON.stringify({ seq: line, record: chat }));
      }
    }
    appendEntries(db, botStream, entries, { now: EPOCH });
    db.exec("COMMIT");
  }
} finally {
  db.close();
}
console.log(JSON.stringify({
  bots: BOT_COUNT,
  rows: BOT_COUNT * HISTORY_LIMIT,
  messages: BOT_COUNT * HISTORY_PER_BOT,
  dbBytes: statSync(dbPath).size,
}));
