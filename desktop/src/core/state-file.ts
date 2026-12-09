import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, renameSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "./durable/atomic";

type ParseResult<T> = { success: true; data: T } | { success: false };

interface StateFileOptions<T> {
  path: string;
  /** Trusted data directory, defaulting to the file's parent. Descendant directories must not be symlinks. */
  dataDir?: string;
  /** Zod and lightweight decoders both satisfy this interface. */
  schema: { safeParse(input: unknown): ParseResult<T> };
  fallback(): T;
  /** Keep corrupt bytes in place on read, or move them aside immediately. Both preserve them before a write. */
  onCorrupt: "fallback" | "keep-and-rename";
  space?: number;
  maxBytes?: number;
}

export interface StateFile<T> {
  read(): T;
  write(value: T): void;
}

type FileContents<T> =
  | { kind: "missing" }
  | { kind: "invalid"; stat: Stats }
  | { kind: "valid"; value: T };

function checkDirectory(path: string, root: string): void {
  // The configured root can be reached through a symlink, including a symlink at the root itself.
  // Inside it, each component is checked before looking up the next one.
  if (path !== root) checkDirectory(dirname(path), root);
  const stat = path === root
    ? statSync(path, { throwIfNoEntry: false })
    : lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Unexpected state file directory");
}

function fileStat(file: string, root: string): Stats | undefined {
  checkDirectory(dirname(file), root);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Expected a regular state file");
  return stat;
}

function sameFile(first: Stats, second: Stats): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

function inspect<T>(file: string, root: string, schema: StateFileOptions<T>["schema"], maxBytes?: number): FileContents<T> {
  const stat = fileStat(file, root);
  if (!stat) return { kind: "missing" };
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const opened = fstatSync(fd);
    const current = fileStat(file, root);
    if (!opened.isFile() || !current || !sameFile(stat, opened) || !sameFile(current, opened)) {
      throw new Error("State file changed during open");
    }
    if (maxBytes === undefined) text = readFileSync(fd, "utf8");
    else {
      if (opened.size > maxBytes) return { kind: "invalid", stat };
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const got = readSync(fd, bytes, length, bytes.length - length, null);
        if (got === 0) break;
        length += got;
      }
      if (length > maxBytes) return { kind: "invalid", stat };
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    }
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

function keepCorruptFile(file: string, root: string, stat: Stats): void {
  const current = fileStat(file, root);
  if (!current || !sameFile(stat, current)) throw new Error("State file changed before quarantine");
  renameSync(file, `${file}.corrupt-${Date.now()}-${randomUUID()}`);
}

export function stateFile<T>(options: StateFileOptions<T>): StateFile<T> {
  const absolute = resolve(options.path);
  const root = resolve(options.dataDir ?? dirname(absolute));
  const withinRoot = relative(root, absolute);
  if (!withinRoot || isAbsolute(withinRoot) || withinRoot === ".." || withinRoot.startsWith(".." + sep)) {
    throw new Error("State file must be inside the data directory");
  }
  const file = resolve(root, withinRoot);
  return {
    read() {
      try {
        const contents = inspect(file, root, options.schema, options.maxBytes);
        if (contents.kind === "valid") return contents.value;
        if (contents.kind === "invalid" && options.onCorrupt === "keep-and-rename") {
          keepCorruptFile(file, root, contents.stat);
        }
      } catch {
        // A failed read or quarantine is recoverable for readers. Writes recheck the file.
      }
      return options.fallback();
    },
    write(value) {
      const text = JSON.stringify(value, null, options.space);
      if (text === undefined) throw new Error("State file value is not JSON");
      if (options.maxBytes !== undefined && Buffer.byteLength(text) > options.maxBytes) throw new Error("State file is too large");
      const contents = inspect(file, root, options.schema, options.maxBytes);
      if (contents.kind === "invalid") keepCorruptFile(file, root, contents.stat);
      writeFileAtomic(file, text);
    },
  };
}
