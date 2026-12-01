import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, type Stats } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeFileAtomic } from "./durable/atomic";

type ParseResult<T> = { success: true; data: T } | { success: false };

interface StateFileOptions<T> {
  path: string;
  /** Zod and lightweight decoders both satisfy this interface. */
  schema: { safeParse(input: unknown): ParseResult<T> };
  fallback(): T;
  /** Keep corrupt bytes in place on read, or move them aside immediately. Both preserve them before a write. */
  onCorrupt: "fallback" | "keep-and-rename";
  space?: number;
}

export interface StateFile<T> {
  read(): T;
  write(value: T): void;
}

type FileContents<T> =
  | { kind: "missing" }
  | { kind: "invalid"; stat: Stats }
  | { kind: "valid"; value: T };

// State lives in an app-owned directory tree. Refuse symlinked directories on the way
// to the file. macOS exposes these standard paths as aliases under /private.
function statePath(path: string): string {
  const file = resolve(path);
  return process.platform === "darwin" ? file.replace(/^\/(tmp|var|etc)\//, "/private/$1/") : file;
}

function checkDirectory(path: string): void {
  const parent = dirname(path);
  if (parent !== path) checkDirectory(parent);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Unexpected state file directory");
}

function fileStat(file: string): Stats | undefined {
  checkDirectory(dirname(file));
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Expected a regular state file");
  return stat;
}

function sameFile(first: Stats, second: Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

function inspect<T>(file: string, schema: StateFileOptions<T>["schema"]): FileContents<T> {
  const stat = fileStat(file);
  if (!stat) return { kind: "missing" };
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const opened = fstatSync(fd);
    const current = fileStat(file);
    if (!opened.isFile() || !current || !sameFile(stat, opened) || !sameFile(current, opened)) {
      throw new Error("State file changed during open");
    }
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "invalid", stat };
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? { kind: "valid", value: parsed.data } : { kind: "invalid", stat };
}

function keepCorruptFile(file: string, stat: Stats): void {
  const current = fileStat(file);
  if (!current || !sameFile(stat, current)) throw new Error("State file changed before quarantine");
  renameSync(file, `${file}.corrupt-${Date.now()}-${randomUUID()}`);
}

export function stateFile<T>(options: StateFileOptions<T>): StateFile<T> {
  const file = statePath(options.path);
  return {
    read() {
      try {
        const contents = inspect(file, options.schema);
        if (contents.kind === "valid") return contents.value;
        if (contents.kind === "invalid" && options.onCorrupt === "keep-and-rename") {
          keepCorruptFile(file, contents.stat);
        }
      } catch {
        // A failed read or quarantine is recoverable for readers. Writes recheck the file.
      }
      return options.fallback();
    },
    write(value) {
      const text = JSON.stringify(value, null, options.space);
      if (text === undefined) throw new Error("State file value is not JSON");
      const contents = inspect(file, options.schema);
      if (contents.kind === "invalid") keepCorruptFile(file, contents.stat);
      writeFileAtomic(file, text);
    },
  };
}
