import { execFileSync } from "node:child_process";
import { constants, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { stateFile } from "../../src/core/state-file";
import { REF_LIMIT, StorageBook } from "../../src/core/storage";
import { tempDir } from "../helpers";

const io = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: unknown, flags: unknown) => void) | undefined,
  afterFstat: undefined as (() => void) | undefined,
  beforeRead: undefined as ((source: unknown) => void) | undefined,
  beforeSync: undefined as ((fd: number) => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync(...args: Parameters<typeof fs.openSync>) {
      io.beforeOpen?.(args[0], args[1]);
      return fs.openSync(...args);
    },
    fstatSync(fd: number) {
      const stat = fs.fstatSync(fd);
      io.afterFstat?.();
      return stat;
    },
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      io.beforeRead?.(args[0]);
      return fs.readFileSync(...args);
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
  io.afterFstat = undefined;
  io.beforeRead = undefined;
  io.beforeSync = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function book(path: string, onCorrupt: "fallback" | "keep-and-rename" = "keep-and-rename", dataDir?: string, maxBytes?: number) {
  return stateFile({
    path,
    dataDir,
    maxBytes,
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

it("rejects an oversized UTF-8 write and preserves the file at the exact limit", () => {
  const path = join(folder(), "state.json");
  const state = book(path, "fallback", undefined, 5);
  state.write("字");
  expect(state.read()).toBe("字");
  expect(() => state.write("字a")).toThrow(/too large/);
  expect(readFileSync(path, "utf8")).toBe('"字"');
});

it.each([
  { opened: '"ok" ', read: '"ok"', direction: "shrinks" },
  { opened: '"ok"', read: '"ok" ', direction: "grows" },
])("refuses oversized JSON when the opened inode $direction during inspection", ({ opened, read }) => {
  const path = join(folder(), "state.json");
  writeFileSync(path, opened);
  const state = book(path, "fallback", undefined, 4);
  io.afterFstat = () => writeFileSync(path, read);
  expect(state.read()).toBe("empty");
  expect(readFileSync(path, "utf8")).toBe(read);
});

it("returns a fresh mutable fallback on every read", () => {
  const state = stateFile<{ items: string[] }>({
    path: join(folder(), "state.json"),
    schema: { safeParse: () => ({ success: false }) },
    fallback: () => ({ items: [] }),
    onCorrupt: "fallback",
  });

  const first = state.read();
  first.items.push("local change");
  expect(state.read()).toEqual({ items: [] });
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

it.each(["at", "above"])("reads and writes through a symlink %s the configured data directory", (position) => {
  const dir = folder();
  const actualParent = folder();
  const link = join(dir, "redirected");
  symlinkSync(actualParent, link, "dir");
  const relativePath = join("nested", "state.json");
  const actualFile = join(actualParent, "data", relativePath);
  const path = join(link, "data", relativePath);
  const root = position === "at" ? link : join(link, "data");
  const state = book(path, "keep-and-rename", root);
  state.write("first");
  expect(state.read()).toBe("first");
  state.write("replacement");
  expect(readFileSync(actualFile, "utf8")).toBe('"replacement"');
});

it("refuses a state path outside its configured data directory", () => {
  const dir = folder();
  const path = join(dir, "state.json");
  expect(() => book(path, "keep-and-rename", join(dir, "data"))).toThrow(/inside the data directory/);
});

it("refuses to traverse a symlink inside the data directory for reads or writes", () => {
  const dir = folder();
  const targetDir = folder();
  const nested = join(targetDir, "nested");
  mkdirSync(nested);
  const target = join(nested, "state.json");
  writeFileSync(target, '"outside"');
  const link = join(dir, "link");
  symlinkSync(targetDir, link, "dir");
  const state = book(join(link, "nested", "state.json"), "keep-and-rename", dir);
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

it.runIf(process.platform === "linux")("opens a FIFO substituted after stat without blocking", () => {
  const path = join(folder(), "state.json");
  writeFileSync(path, '"original"');
  let openFlags: unknown;
  io.beforeOpen = (opening, flags) => {
    if (opening !== path) return;
    rmSync(path);
    execFileSync("mkfifo", [path]);
    openFlags = flags;
    // Refuse to execute a blocking open so a mutant fails the assertion instead of hanging Vitest.
    if (typeof flags !== "number" || !(flags & constants.O_NONBLOCK)) {
      throw new Error("Test prevented a blocking FIFO open");
    }
  };

  expect(book(path).read()).toBe("empty");
  expect(lstatSync(path).isFIFO()).toBe(true);
  expect(typeof openFlags === "number" && !!(openFlags & constants.O_NONBLOCK)).toBe(true);
});

it.each([
  { bytes: '"original"', value: "original" },
  { bytes: "{broken", value: "empty" },
])("uses the verified descriptor and protects a replacement from quarantine ($bytes)", ({ bytes, value }) => {
  const dir = folder();
  const path = join(dir, "state.json");
  const original = join(dir, "saved.json");
  writeFileSync(path, bytes);
  io.beforeRead = () => {
    io.beforeRead = undefined;
    renameSync(path, original);
    writeFileSync(path, '"replacement"');
  };

  expect(book(path).read()).toBe(value);
  expect(readdirSync(dir).sort()).toEqual(["saved.json", "state.json"]);
  expect(readFileSync(path, "utf8")).toBe('"replacement"');
  expect(readFileSync(original, "utf8")).toBe(bytes);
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

it("opens existing storage without rewriting it, retaining valid references", () => {
  const path = join(folder(), "storage.json");
  const fixture = '{ "bots": { "B1": [{ "id": "x", "path": "/kept", "added": 1 }, { "id": 5 }] } }\n';
  writeFileSync(path, fixture);
  const storage = new StorageBook(path, () => 2);
  expect(storage.refs("b1")).toEqual([{ id: "x", path: "/kept", added: 1 }]);
  expect(readFileSync(path, "utf8")).toBe(fixture);
  storage.add("b1", ["/new"]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
    v: 1,
    bots: { B1: [{ id: expect.any(String), path: "/new", added: 2 }, { id: "x", path: "/kept", added: 1 }] },
  });
});

it("writes the storage format with one space per indentation level and no trailing newline", () => {
  const path = join(folder(), "storage.json");
  writeFileSync(path, '{"bots":{"B1":[{"id":"x","path":"/kept","added":1}]}}');
  const storage = new StorageBook(path, () => 2);
  expect(storage.add("b1", ["/kept"])).toBe(0);
  expect(readFileSync(path, "utf8")).toBe(`{
 "v": 1,
 "bots": {
  "B1": [
   {
    "id": "x",
    "path": "/kept",
    "added": 2
   }
  ]
 }
}`);
});

it.each(["{broken", "{}", '{"v":1}', '{"bots":[]}'])("preserves damaged storage.json %s when the next add recovers the book", (bytes) => {
  const dir = folder();
  const path = join(dir, "storage.json");
  writeFileSync(path, bytes);
  const storage = new StorageBook(path);
  expect(storage.add("b1", ["/kept"])).toBe(1);
  expect(storage.refs("b1").map(({ path }) => path)).toEqual(["/kept"]);
  const backup = readdirSync(dir).find((name) => name.startsWith("storage.json.corrupt-"));
  expect(backup).toBeDefined();
  expect(readFileSync(join(dir, backup!), "utf8")).toBe(bytes);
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
