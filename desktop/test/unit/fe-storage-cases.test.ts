// The portable storage cases (test/fe-storage-cases.ts) against the in-memory and SQLite storages,
// plus the static check that fe-link never uses localStorage.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryFeStorage } from "../../src/fe-link";
import { SqliteFeStorage } from "../../src/fe-link/sqlite-storage";
import { runStorageCases, STORAGE_CASES } from "../fe-storage-cases";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("portable storage cases", () => {
  it("pass on the in-memory storage", async () => {
    let storage = new MemoryFeStorage();
    const results = await runStorageCases({ open: async () => storage, wipe: async () => { storage = new MemoryFeStorage(); }, noValidation: true });
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results).toHaveLength(STORAGE_CASES.length);
  });

  it("pass on the SQLite storage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fe-cases-"));
    dirs.push(dir);
    const file = join(dir, "fe.db");
    const results = await runStorageCases({
      open: async () => new SqliteFeStorage(file),
      wipe: async () => { for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true }); },
    });
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });
});

describe("fe-link storage rules (D45)", () => {
  const desktop = join(__dirname, "../..");
  const files = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name === "dist") return [];
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx|mts|js|mjs|html)$/.test(name) ? [path] : [];
  });

  it("no localStorage in fe-link", () => {
    const checked = files(join(desktop, "src/fe-link"));
    expect(checked.length).toBeGreaterThan(0);
    for (const file of checked) expect(readFileSync(file, "utf8"), file).not.toMatch(/localStorage/);
  });
});
