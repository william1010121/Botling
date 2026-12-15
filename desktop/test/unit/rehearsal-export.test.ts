import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { exportRehearsal } from "../../scripts/export-core-v5-rehearsal";
import { openDb } from "../../src/server/store/sqlite";

it("exports only selected projects from a v3 backup, preserving order, the attachments' byte hashes and archived waiting state", () => {
  const root = mkdtempSync(join(tmpdir(), "rehearsal-export-"));
  try {
    const file = join(root, "backup.db");
    const db = openDb(file);
    // A content id names the source path (not its bytes): the export hashes the file as it is now.
    const id = (n: string) => "sha256:" + n.repeat(64);
    const sources = join(root, "sample dir");
    mkdirSync(sources);
    const image = join(sources, "image.png");
    const bytes = Buffer.from("the image's bytes");
    writeFileSync(image, bytes);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const gone = join(sources, "gone.png");
    const linked = join(sources, "linked.png");
    symlinkSync(image, linked);
    try {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE bots (botId TEXT PRIMARY KEY, settings TEXT, model TEXT);
        CREATE TABLE messages (botId TEXT, msgId TEXT, rev INTEGER, seq INTEGER, body TEXT);
        CREATE TABLE content_names (stream TEXT, line TEXT, path TEXT, id TEXT, seq INTEGER);
        CREATE TABLE content (id TEXT, state TEXT, path TEXT);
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
        attachments: [image, gone, linked].map((path) => ({ url: pathToFileURL(path).href, name: "image.png", kind: "image" })),
      }));
      for (const [path, n] of [[image, "a"], [gone, "b"], [linked, "c"]] as const) {
        db.prepare("INSERT INTO content_names VALUES (?, ?, ?, ?, ?)").run("bot:demo", "first", path, id(n), 1);
        db.prepare("INSERT INTO content VALUES (?, ?, ?)").run(id(n), "ready", path);
        db.prepare("INSERT INTO content_refs VALUES (?, ?, ?)").run(id(n), "bot:demo", 1);
      }
      expect(() => exportRehearsal(file, ["demo"])).toThrow(/full v3 backup/);
      db.prepare("INSERT INTO meta VALUES (?, ?)").run("backupAt", "1000");
    } finally { db.close(); }

    const assetsDir = join(root, "assets");
    mkdirSync(assetsDir);
    const result = exportRehearsal(file, ["demo"], { assetsDir });
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]).toMatchObject({
      id: "demo", name: "Rehearsal", waitingCount: 1, archived: { permissionState: "confirmation-required" },
      messages: [
        // The bytes' hash, never the id; a deleted source and a link at the source path give null.
        { id: "first", role: "user", text: "Input", attachments: [
          { name: "image.png", sha256: hash }, { name: "image.png", sha256: null }, { name: "image.png", sha256: null },
        ] },
        { id: "second", role: "worker", text: "Continue?" },
      ],
    });
    expect(readFileSync(join(assetsDir, hash)).equals(bytes)).toBe(true);
    expect(statSync(join(assetsDir, hash)).mode & 0o777).toBe(0o600);
    expect(exportRehearsal(file, ["demo"]).projects[0]!.messages[0]!.attachments[0]!.sha256).toBe(hash);
    expect(() => exportRehearsal(file, ["missing"])).toThrow(/Unknown project/);
    expect(() => exportRehearsal(file, ["demo", "demo"])).toThrow(/distinct project/);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
