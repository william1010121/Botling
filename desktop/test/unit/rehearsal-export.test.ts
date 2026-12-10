import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { exportRehearsal } from "../../scripts/export-core-v5-rehearsal";
import { openDb } from "../../src/server/store/sqlite";

it("exports only selected projects from a v3 backup, preserving order, attachment IDs and archived waiting state", () => {
  const root = mkdtempSync(join(tmpdir(), "rehearsal-export-"));
  try {
    const file = join(root, "backup.db");
    const db = openDb(file);
    const hash = "a".repeat(64);
    try {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE bots (botId TEXT PRIMARY KEY, settings TEXT, model TEXT);
        CREATE TABLE messages (botId TEXT, msgId TEXT, rev INTEGER, seq INTEGER, body TEXT);
        CREATE TABLE content_names (stream TEXT, line TEXT, path TEXT, id TEXT, seq INTEGER);
        CREATE TABLE content (id TEXT, state TEXT);
        CREATE TABLE content_refs (id TEXT, stream TEXT, seq INTEGER);
        CREATE TABLE lists (botId TEXT, name TEXT, body TEXT);
        CREATE TABLE rows (stream TEXT, key TEXT, body TEXT, deleted INTEGER);
      `);
      const bot = db.prepare("INSERT INTO bots VALUES (?, ?, ?)");
      bot.run("demo", JSON.stringify({ name: "Rehearsal" }), "mock");
      bot.run("unselected", JSON.stringify({ name: "Unselected" }), "mock");
      const insert = db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?)");
      const time = "2026-01-01T00:00:00.000Z";
      insert.run("demo", "second", 2, 2, JSON.stringify({ id: "second", role: "bot", text: "Continue?", time,
        approval: { tool: "write", expires: null } }));
      insert.run("demo", "first", 1, 1, JSON.stringify({
        id: "first", role: "user", text: "Input", time,
        attachments: [{ url: "file:///sample%20dir/image.png", name: "image.png", kind: "image" }],
      }));
      db.prepare("INSERT INTO content_names VALUES (?, ?, ?, ?, ?)").run(
        "bot:demo", "first", "/sample dir/image.png", "sha256:" + hash, 1,
      );
      db.prepare("INSERT INTO content VALUES (?, ?)").run("sha256:" + hash, "ready");
      db.prepare("INSERT INTO content_refs VALUES (?, ?, ?)").run("sha256:" + hash, "bot:demo", 1);
      expect(() => exportRehearsal(file, ["demo"])).toThrow(/full v3 backup/);
      db.prepare("INSERT INTO meta VALUES (?, ?)").run("backupAt", "1000");
    } finally { db.close(); }

    const result = exportRehearsal(file, ["demo"]);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({
      id: "demo", name: "Rehearsal", waitingCount: 1, archived: { permissionState: "confirmation-required" },
      messages: [
        { id: "first", role: "user", text: "Input", attachments: [{ name: "image.png", sha256: hash }] },
        { id: "second", role: "worker", text: "Continue?" },
      ],
    });
    expect(() => exportRehearsal(file, ["missing"])).toThrow(/Unknown project/);
    expect(() => exportRehearsal(file, ["demo", "demo"])).toThrow(/distinct project/);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
