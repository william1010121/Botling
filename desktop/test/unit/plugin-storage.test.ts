// @vitest-environment node
// `api.storage` (Web/host/src/api.ts): only a missing storage.json is empty. A damaged one is set aside as
// storage.json.bad (never written over, never more than one), one that cannot be read is never replaced, and a save
// is one rename. The host's "log" note reaches the core's log (desktop/src/core/plugins/host-events.ts).
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApi } from "../../../Web/host/src/api";
import { newLoaded, type HostSide } from "../../../Web/host/src/api-types-botling";
import { notified } from "../../src/core/plugins/host-events";
import { tempDir } from "../helpers";

function open(dir: string) {
  const notes: { method: string; params: any }[] = [];
  const host: HostSide = { request: async () => null, notify: (method, params) => notes.push({ method, params }), announceLater: () => {}, announceNow: () => {} };
  const { storage } = createApi(host, newLoaded({ name: "p", version: "1.0.0", main: "", fingerprint: "1", settings: {}, storageDir: dir }));
  return { storage, notes };
}

const fileIn = (dir: string) => join(dir, "storage.json");
const badIn = (dir: string) => join(dir, "storage.json.bad");

describe("plugin storage", () => {
  it("a missing file is empty, with no backup and no log line", () => {
    const dir = tempDir("plugin-storage-");
    const { storage, notes } = open(dir);
    expect(storage.get("a")).toBeUndefined();
    storage.set("a", 1);
    expect(JSON.parse(readFileSync(fileIn(dir), "utf8"))).toEqual({ a: 1 });
    expect(readdirSync(dir)).toEqual(["storage.json"]);
    expect(notes).toEqual([]);
  });

  it.each(['{"a": 1, "secret-ish', "", "null", "[1,2]", "7", '"text"'])("content %j is set aside as it was, logged once, and the plugin goes on", (content) => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(fileIn(dir), content);
    const { storage, notes } = open(dir);
    expect(storage.get("a")).toBeUndefined();
    storage.set("b", 2);
    expect(storage.get("b")).toBe(2);
    expect(readFileSync(badIn(dir), "utf8")).toBe(content);
    expect(JSON.parse(readFileSync(fileIn(dir), "utf8"))).toEqual({ b: 2 });
    expect(notes).toEqual([{ method: "log", params: { plugin: "p", text: expect.stringContaining("storage.json.bad") } }]);
    expect(notes[0]!.params.text).not.toContain("secret-ish");
  });

  it("a later damaged file never replaces the backup, and is itself left alone", () => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(badIn(dir), "first");
    writeFileSync(fileIn(dir), "second");
    const { storage, notes } = open(dir);
    expect(storage.get("a")).toBeUndefined();
    expect(() => storage.set("a", 1)).toThrow("storage.json.bad");
    expect(readFileSync(badIn(dir), "utf8")).toBe("first");
    expect(readFileSync(fileIn(dir), "utf8")).toBe("second");
    expect(readdirSync(dir).sort()).toEqual(["storage.json", "storage.json.bad"]);
    expect(notes).toHaveLength(1);
  });

  // Root reads anything, so the refusal cannot be made there.
  it.skipIf(process.getuid?.() === 0)("a file that cannot be read is not replaced, and is read again later", () => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(fileIn(dir), '{"a":1}');
    chmodSync(fileIn(dir), 0o200);
    const { storage } = open(dir);
    expect(() => storage.get("a")).toThrow("EACCES");
    expect(() => storage.set("b", 2)).toThrow("EACCES");
    chmodSync(fileIn(dir), 0o600);
    expect(readFileSync(fileIn(dir), "utf8")).toBe('{"a":1}');
    expect(existsSync(badIn(dir))).toBe(false);
    expect(storage.get("a")).toBe(1);
  });

  it("a save replaces the file by a rename and leaves no temporary file", () => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(fileIn(dir), '{"a":1}');
    const before = statSync(fileIn(dir)).ino;
    open(dir).storage.set("b", 2);
    expect(statSync(fileIn(dir)).ino).not.toBe(before);
    expect(readdirSync(dir)).toEqual(["storage.json"]);
  });

  it("the host's log note becomes one line in the core's log", () => {
    const lines: string[] = [];
    const core = { options: { world: { log: (line: string) => lines.push(line) } }, loaded: (name: string) => (name === "p" ? { manifest: { name } } : null) };
    notified.call(core as never, "log", { plugin: "p", text: "set aside\nas storage.json.bad" });
    notified.call(core as never, "log", { plugin: "other", text: "no" });
    expect(lines).toEqual(["plugin p: set aside as storage.json.bad"]);
  });
});
