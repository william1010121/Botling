import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { stateFile } from "../../src/core/state-file";
import { REF_LIMIT, StorageBook } from "../../src/core/storage";
import { tempDir } from "../helpers";

const io = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: unknown) => void) | undefined,
  beforeSync: undefined as ((fd: number) => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync(...args: Parameters<typeof fs.openSync>) {
      io.beforeOpen?.(args[0]);
      return fs.openSync(...args);
    },
    fsyncSync(fd: number) {
      io.beforeSync?.(fd);
      fs.fsyncSync(fd);
    },
  };
});

const dirs: string[] = [];
function folder(): string {
  const dir = tempDir("state-file");
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  io.beforeOpen = undefined;
  io.beforeSync = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function book(path: string, onCorrupt: "fallback" | "keep-and-rename" = "keep-and-rename") {
  return stateFile({
    path,
    schema: {
      safeParse: (input) => typeof input === "string" ? { success: true, data: input } : { success: false },
    },
    fallback: () => "empty",
    onCorrupt,
  });
}

it("reads a missing file without creating it and can write it on demand", () => {
  const dir = folder();
  const state = book(join(dir, "nested", "state.json"));
  expect(state.read()).toBe("empty");
  expect(readdirSync(dir)).toEqual([]);
  state.write("saved");
  expect(state.read()).toBe("saved");
});

it.each(['{"value":', '{"value":3}'])("keeps corrupt bytes from %s before publishing replacement state", (bytes) => {
  const dir = folder();
  const path = join(dir, "state.json");
  writeFileSync(path, bytes);
  const state = book(path);
  expect(state.read()).toBe("empty");
  const [backup] = readdirSync(dir);
  expect(backup).toMatch(/^state\.json\.corrupt-\d+-/);
  expect(readFileSync(join(dir, backup!), "utf8")).toBe(bytes);
  state.write("recovered");
  expect(state.read()).toBe("recovered");
  expect(readFileSync(join(dir, backup!), "utf8")).toBe(bytes);
});

it("can defer moving a corrupt file until the first write", () => {
  const dir = folder();
  const path = join(dir, "state.json");
  writeFileSync(path, "3");
  const state = book(path, "fallback");
  expect(state.read()).toBe("empty");
  expect(readdirSync(dir)).toEqual(["state.json"]);
  expect(readFileSync(path, "utf8")).toBe("3");
  state.write("recovered");
  const backup = readdirSync(dir).find((name) => name.startsWith("state.json.corrupt-"));
  expect(backup).toBeDefined();
  expect(readFileSync(join(dir, backup!), "utf8")).toBe("3");
  expect(state.read()).toBe("recovered");
});

it("refuses to read or replace a symlink even when its target is missing", () => {
  const dir = folder();
  const targetDir = folder();
  const path = join(dir, "state.json");
  const target = join(targetDir, "other.json");
  symlinkSync(target, path);
  const state = book(path);
  expect(state.read()).toBe("empty");
  expect(() => state.write("replacement")).toThrow(/regular state file/);
  expect(readdirSync(targetDir)).toEqual([]);

  writeFileSync(target, '"outside"');
  expect(state.read()).toBe("empty");
  expect(() => state.write("replacement")).toThrow(/regular state file/);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe('"outside"');
});

it("refuses to traverse a symlinked ancestor for reads or writes", () => {
  const dir = folder();
  const targetDir = folder();
  const nested = join(targetDir, "nested");
  mkdirSync(nested);
  const target = join(nested, "state.json");
  writeFileSync(target, '"outside"');
  const link = join(dir, "link");
  symlinkSync(targetDir, link, "dir");
  const state = book(join(link, "nested", "state.json"));
  expect(state.read()).toBe("empty");
  expect(() => state.write("replacement")).toThrow(/state file directory/);
  expect(readFileSync(target, "utf8")).toBe('"outside"');
});

it.each(["symlink", "regular file"])("refuses a %s substituted between stat and open", (kind) => {
  const dir = folder();
  const path = join(dir, "state.json");
  const substitute = join(dir, "replacement.json");
  writeFileSync(path, '"original"');
  writeFileSync(substitute, '"replacement"');
  io.beforeOpen = (opening) => {
    if (opening !== path) return;
    renameSync(path, join(dir, "saved.json"));
    if (kind === "symlink") symlinkSync(substitute, path);
    else renameSync(substitute, path);
  };
  expect(book(path).read()).toBe("empty");
});

it("keeps the committed file byte-for-byte when syncing the staged replacement fails", () => {
  const dir = folder();
  const path = join(dir, "state.json");
  const state = book(path);
  state.write("committed");
  const before = readFileSync(path);
  const failure = new Error("test: staged file sync failed");
  io.beforeSync = () => {
    const staged = readdirSync(dir).find((name) => name.endsWith(".tmp"));
    expect(staged).toBeDefined();
    expect(readFileSync(join(dir, staged!), "utf8")).toBe('"uncommitted"');
    throw failure;
  };
  expect(() => state.write("uncommitted")).toThrow(failure);
  expect(readFileSync(path)).toEqual(before);
  expect(state.read()).toBe("committed");
});

it("opens existing storage without rewriting it, retaining valid references and handling data keys", () => {
  const path = join(folder(), "storage.json");
  const fixture = '{ "bots": { "B1": [{ "id": "x", "path": "/kept", "added": 1 }, { "id": 5 }], "__proto__": [] } }\n';
  writeFileSync(path, fixture);
  const storage = new StorageBook(path, () => 2);
  expect(storage.refs("b1")).toEqual([{ id: "x", path: "/kept", added: 1 }]);
  expect(storage.refs("__proto__")).toEqual([]);
  expect(storage.refs("constructor")).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(fixture);
  storage.add("b1", ["/new"]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    v: 1,
    bots: { B1: [{ id: expect.any(String), path: "/new", added: 2 }, { id: "x", path: "/kept", added: 1 }] },
  });
});

it("preserves a damaged storage.json when the next add recovers the book", () => {
  const dir = folder();
  const path = join(dir, "storage.json");
  writeFileSync(path, "{broken");
  const storage = new StorageBook(path);
  expect(storage.add("b1", ["/kept"])).toBe(1);
  expect(storage.refs("b1").map(({ path }) => path)).toEqual(["/kept"]);
  const backup = readdirSync(dir).find((name) => name.startsWith("storage.json.corrupt-"));
  expect(readFileSync(join(dir, backup!), "utf8")).toBe("{broken");
});

it("round-trips a full storage book with long UTF-8 paths and JSON escaping", () => {
  const path = join(folder(), "storage.json");
  const storage = new StorageBook(path, () => 10);
  // Per-bot cap with near-4 KiB paths and near-255-byte components.
  // The number of bots has no file-format cap, so exercise a populated book.
  const prefix = ('/' + "文".repeat(82) + '\n"\\').repeat(16);
  const paths = Array.from({ length: REF_LIMIT }, (_, i) => `${prefix}/${i}`);
  for (const id of ["A", "B", "C"]) expect(storage.add(id, paths)).toBe(REF_LIMIT);
  const reopened = new StorageBook(path);
  for (const id of ["A", "B", "C"]) {
    expect(reopened.refs(id).map((ref) => ref.path)).toEqual(paths.slice().reverse());
  }
});
