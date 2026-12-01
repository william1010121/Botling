import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Botlingd } from "../../src/server/botlingd";
import { migrate } from "../../src/server/store/schema";
import { openDb } from "../../src/server/store/sqlite";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop } from "../helpers";

const FLAG = "BOTLING_CHAT_REBUILD_SHADOW";
const prefix = "chat rebuild shadow: ";
const privateChat = "C24c private fixture chat must stay out of startup logs";
const privateError = "C24c private audit failure must stay out of startup logs";

async function startup(flag: string) {
  const dataDir = testRoot("shadow");
  try {
    const db = openDb(join(dataDir, "server.db"));
    try {
      migrate(db);
      const id = "C24C0000-0000-4000-8000-000000000001";
      db.prepare("INSERT INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, 1, 1, ?)")
        .run(id, id, JSON.stringify({ id, role: "user", text: privateChat, time: "2026-01-01T00:00:00.000Z" }));
    } finally {
      db.close();
    }

    const log: string[] = [];
    const daemon = await Botlingd.start({
      env: botlingdEnv(dataDir, { [FLAG]: flag }),
      outDir: join(desktop, "out"),
      log: (line) => log.push(line),
      compaction: false,
    });
    await daemon.stop();
    return { log, audit: log.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length)) };
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

it("audits a seeded message on startup and logs only counts", async () => {
  const { audit, log } = await startup("1");
  expect(audit).toHaveLength(1);
  expect(JSON.parse(audit[0])).toEqual({
    bots: 1, messages: 1, rows: 0, candidates: 0, matchedRecords: 0,
    viewOnly: 1, invalidParent: 0, invalidPayload: 0, invalidRow: 0, oversizedRowSlices: 0,
    messageOnly: 1, rowOnly: 0, removedRows: 0, tombstones: 0, tombstoneConflicts: 0, outsideMessageTail: 0,
    duplicateRows: 0, sequenceTies: 0, reordered: 0, recordMismatch: 0, viewMismatch: 0,
    fulltextRecovered: 0, fulltextStale: 0, fulltextConflict: 0, unresolvedTextCut: 0, textAtViewLimit: 0, preFitTextLoss: 0,
  });
  expect(log.join("\n")).not.toContain(privateChat);
});

it.each(["0", "true", "", "2"])("does not audit on startup with flag %j", async (flag) => {
  expect((await startup(flag)).audit).toEqual([]);
});

it("starts and logs a counts-only failure when the audit throws", async () => {
  const auditFailure = vi.fn(() => { throw new Error(privateError); });
  vi.doMock("../../src/server/botstore/chat-rebuild", () => ({ inspectChatRebuild: auditFailure }));
  try {
    const { audit, log } = await startup("1");
    expect(auditFailure).toHaveBeenCalledOnce();
    expect(audit).toEqual(['{"failed":1}']);
    expect(log.join("\n")).not.toContain(privateError);
  } finally {
    vi.doUnmock("../../src/server/botstore/chat-rebuild");
  }
});

it("starts and logs a counts-only failure when loading the audit module fails", async () => {
  vi.doMock("../../src/server/botstore/chat-rebuild", () => { throw new Error(privateError); });
  try {
    const { audit, log } = await startup("1");
    expect(audit).toEqual(['{"failed":1}']);
    expect(log.join("\n")).not.toContain(privateError);
  } finally {
    vi.doUnmock("../../src/server/botstore/chat-rebuild");
  }
});
