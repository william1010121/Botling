// M5-08b: Plugin API `content.fetch(ref)` across Web/host/src/api.ts, Core/Plugins, and
// server/content/plugin-read.ts (reusing PluginContentRead, CoreOptions.content, and M5-08a errors, D74/Q-C7).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Host, type BotlingApi, type HostPluginSpec } from "../../../Web/host/src/host";
import { type EntryRef, type MessageOf, type StreamId } from "../../src/protocol";
import type { HostCommand, HostHandlers } from "../../src/core/plugins/host-client";
import { testSealer } from "../../src/core/plugins/secrets";
import { Core, type CoreOptions } from "../../src/core/server";
import { ContentService, statSig, type LineLike } from "../../src/server/content";
import { copyChecked, PluginContentRead } from "../../src/server/content/plugin-read";
import { ensureStream } from "../../src/server/log";
import { openServerStore, type ServerStore } from "../../src/server/store";
import { expectSameBytes, tempDir, until } from "../helpers";

const MiB = 1024 * 1024;
const FETCH_MAX_BYTES = 500 * MiB;
const SERVER_A = "srvaaaaaaaaaaaaaaaaaaaaaaa";
const SERVER_B = "srvbbbbbbbbbbbbbbbbbbbbbbb";
const BOT_LOCAL = "bot-local";
const STREAM_LOCAL = `bot:${BOT_LOCAL}` as StreamId;

function makeBytes(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  let x = createHash("sha256").update(seed).digest();
  for (let at = 0; at < size; at += 32) {
    x.copy(out, at);
    x = createHash("sha256").update(x).digest();
  }
  return out;
}

function sha256Id(data: Buffer): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function writePlugin(dir: string, name: string, ccb: Record<string, unknown> = {}) {
  const folder = join(dir, "plugins", name);
  mkdirSync(join(folder, "dist"), { recursive: true });
  writeFileSync(
    join(folder, "package.json"),
    JSON.stringify({
      name,
      displayName: `${name[0]!.toUpperCase()}${name.slice(1)}`,
      version: "1.0.0",
      engines: { ccb: "^2.0.0" },
      ccb: { host: "dist/host.mjs", ...ccb },
    }),
  );
  writeFileSync(join(folder, "dist", "host.mjs"), "export function activate() {}");
}

/** Two ends of a FIFO peer session through the real wire encoder. */
async function postLine(
  svc: ContentService,
  stream: StreamId,
  botId: string,
  lineId: string,
  filePath: string,
): Promise<{ id: string; entry: EntryRef }> {
  const l: LineLike = { id: lineId, text: `![file](${pathToFileURL(filePath).href})`, attachments: [] };
  const body = { botId, message: { id: lineId, role: "bot", text: l.text, time: "2026-11-15T00:00:00.000Z", state: "done" } };
  const { entries, ready } = await svc.appendLine(stream, botId, l, [{ kind: "message.added", body }]);
  await ready;
  const found = svc.find({ t: "content.find", req: "f1", botId, line: lineId, url: pathToFileURL(filePath).href });
  if (!found.ref) throw new Error("expected content.find to return a ref");
  return { id: found.ref.id, entry: entries[0] ? { stream, seq: entries[0].seq } : found.ref.entry };
}

interface Harness {
  root: string;
  coreDir: string;
  storageDir: string;
  core: Core;
  api: BotlingApi;
  storeA: ServerStore;
  serviceA: ContentService;
  setFakeLocalSize: (size: number | null) => void;
  /** Runs after the server answered `content.open`, before fetch copies (the file changed in that gap). */
  setAfterOpen: (fn: ((opened: MessageOf<"content.file">) => void) | null) => void;
  cleanup: () => Promise<void>;
}

async function createHarness(options: {
  contentMode?: "full" | "none" | "read-only";
} = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "plugin-content-fetch-"));
  const dataA = join(root, "server-a");
  const coreDir = tempDir("plugin-content-fetch-core");
  mkdirSync(dataA, { recursive: true });

  const storeA = await openServerStore(dataA);
  await storeA.submit((db) => ensureStream(db, STREAM_LOCAL));

  const serviceA = new ContentService({
    store: storeA,
    dataDir: dataA,
    serverId: SERVER_A,
  });
  let fakeLocalSize: number | null = null;
  let afterOpen: ((opened: MessageOf<"content.file">) => void) | null = null;
  const serviceProxy: Pick<ContentService, "open"> = {
    open: async (msg, opts) => {
      const opened = await serviceA.open(msg, opts);
      if (afterOpen && opened.t === "content.file") afterOpen(opened);
      if (fakeLocalSize !== null && opened.t === "content.file") {
        return { ...opened, sig: { ...opened.sig, size: fakeLocalSize } };
      }
      return opened;
    },
  };

  const realRead = new PluginContentRead({
    serverId: SERVER_A,
    service: serviceProxy,
  });

  writePlugin(coreDir, "fetcher");
  let capturedApi!: BotlingApi;
  let capturedSpec!: HostPluginSpec;
  let handlers!: HostHandlers;
  const host = new Host(
    (msg) => handlers.data(JSON.stringify(msg) + "\n"),
    async (spec: HostPluginSpec) => (api: BotlingApi) => {
      capturedSpec = spec;
      capturedApi = api;
    },
  );
  const node: HostCommand = {
    command: "",
    launch: (_script, _cwd, _env, given) => {
      handlers = given;
      queueMicrotask(() => host.notify("ready", { pid: 4242 }));
      return {
        pid: 4242,
        write: (text) => {
          for (const line of text.split("\n")) {
            if (!line.trim()) continue;
            void host.receive(JSON.parse(line));
          }
        },
        terminate: async () => {},
      };
    },
  };

  const mode = options.contentMode ?? "full";
  const coreOpts: CoreOptions = {
    dataDir: coreDir,
    headConfig() {
      throw new Error("No agent allowed");
    },
    emit() {},
    deferStartup: true,
    routineTickMs: 0,
    componentScanMs: 0,
    waitingScanMs: 0,
    watchMs: 0,
    quitTidyMs: 0,
    plugins: { node, hostScript: "host.mjs", sealer: testSealer("test-key") },
    ...(mode === "none"
      ? {}
      : mode === "read-only"
        ? {
            content: {
              read: async (ref, offset, length) => realRead.read(ref, offset, length),
            },
          }
        : {
            content: {
              read: async (ref, offset, length) => {
                return realRead.read(ref, offset, length);
              },
              fetch: async (storageDir, ref) => {
                return realRead.fetch(storageDir, ref);
              },
            },
          }),
  };

  const core = new Core(coreOpts);
  await core.plugins.start();
  await until(() => Boolean(capturedApi));

  return {
    root,
    coreDir,
    storageDir: capturedSpec.storageDir,
    core,
    api: capturedApi,
    storeA,
    serviceA,
    setFakeLocalSize: (size) => {
      fakeLocalSize = size;
    },
    setAfterOpen: (fn) => {
      afterOpen = fn;
    },
    cleanup: async () => {
      await core.shutdown();
      await serviceA.close();
      await storeA.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

describe("M5-08b: plugin API content.fetch(ref)", () => {
  it("1. a local reference -> path under <storageDir>/content/<id> and bytes equal the file", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const data = makeBytes("local-fetch-1", 4096);
    const file = join(h.root, "sample.pdf");
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l1", file);
    const ref = { owner: SERVER_A, id, entry };

    const fetched = await h.api.content.fetch(ref);
    expect(fetched).toBe(resolve(h.storageDir, "content", id));
    expectSameBytes(readFileSync(fetched), data);
  });

  it("1b. the source rewritten: the next fetch copies the new bytes; a deleted one and a wrong entry are refused", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const file = join(h.root, "big.mp4");
    writeFileSync(file, makeBytes("v1", 8192));
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l-path", file);
    const ref = { owner: SERVER_A, id, entry };
    expectSameBytes(readFileSync(await h.api.content.fetch(ref)), makeBytes("v1", 8192));

    const v2 = makeBytes("v2", 100);
    writeFileSync(file, v2);
    const fetched = await h.api.content.fetch(ref);
    expect(fetched).toBe(resolve(h.storageDir, "content", id));
    expectSameBytes(readFileSync(fetched), v2);

    await expect(
      h.api.content.fetch({ owner: SERVER_A, id, entry: { stream: entry.stream, seq: entry.seq + 99 } }),
    ).rejects.toThrow("That content is not referenced there.");
    unlinkSync(file);
    await expect(h.api.content.fetch(ref)).rejects.toThrow("That file changed or is no longer there.");
    // No partial copy is left behind.
    expect(readdirSync(resolve(h.storageDir, "content"))).toEqual([id]);
  });

  it("2. a second call -> the same path, copied again as the file is now (a tampered copy is replaced), reference check still runs", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const data = makeBytes("local-fetch-reuse", 16 * 1024);
    const file = join(h.root, "reuse.pdf");
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l2", file);
    const ref = { owner: SERVER_A, id, entry };

    const first = await h.api.content.fetch(ref);
    writeFileSync(first, makeBytes("tampered", 1024));
    const second = await h.api.content.fetch(ref);
    expect(second).toBe(first);
    expectSameBytes(readFileSync(second), data);

    await expect(
      h.api.content.fetch({ owner: SERVER_A, id, entry: { stream: entry.stream, seq: entry.seq + 42 } }),
    ).rejects.toThrow("That content is not referenced there.");
  });

  it("3. the file rewritten after the server's check -> refused, nothing left in content/", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const file = join(h.root, "rewritten.pdf");
    writeFileSync(file, makeBytes("checked", 4096));
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l3", file);
    h.setAfterOpen((opened) => {
      writeFileSync(opened.path, makeBytes("newer", 4096));
      utimesSync(opened.path, 1_000_000, 1_000_000);
    });
    await expect(h.api.content.fetch({ owner: SERVER_A, id, entry })).rejects.toThrow("That file changed or is no longer there.");
    expect(readdirSync(resolve(h.storageDir, "content"))).toEqual([]);
  });

  it("3b. a link to the same file put at the checked path after the check -> refused, never followed (CS-17)", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const file = join(h.root, "linked.pdf");
    writeFileSync(file, makeBytes("linked", 4096));
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l3b", file);
    h.setAfterOpen((opened) => {
      // The same inode behind a link: its signature still matches, only the link refuses it.
      const moved = join(h.root, "moved.pdf");
      renameSync(opened.path, moved);
      symlinkSync(moved, opened.path);
    });
    await expect(h.api.content.fetch({ owner: SERVER_A, id, entry })).rejects.toThrow("That file changed or is no longer there.");
    expect(readdirSync(resolve(h.storageDir, "content"))).toEqual([]);
  });

  it("3c. a copy whose write stops partway -> the write error, the earlier copy kept, no partial file", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const file = join(h.root, "partial.pdf");
    const data = makeBytes("partial", 4096);
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l3c", file);
    const ref = { owner: SERVER_A, id, entry };
    const fetched = await h.api.content.fetch(ref);
    const probe = await open(file, "r");
    const handles = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const spy = vi.spyOn(handles, "writeFile").mockImplementationOnce(async function (this: FileHandle, bytes: unknown) {
      await this.write(bytes as Buffer, 0, 100);
      throw new Error("disk full");
    } as never);
    try {
      await expect(h.api.content.fetch(ref)).rejects.toThrow("disk full");
    } finally {
      spy.mockRestore();
    }
    expectSameBytes(readFileSync(fetched), data);
    expect(readdirSync(resolve(h.storageDir, "content"))).toEqual([id]);
  });

  it("4. over 500 MiB (fake the size) -> exact refusal", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const data = makeBytes("too-big-fetch", 1024);
    const file = join(h.root, "huge.pdf");
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l4", file);

    h.setFakeLocalSize(FETCH_MAX_BYTES + 1);
    await expect(h.api.content.fetch({ owner: SERVER_A, id, entry })).rejects.toThrow(
      "That file is larger than 500 MB; read it in parts with content.read.",
    );
    h.setFakeLocalSize(null);

  });

  it("5. 2.x core options without world.content / without fetch -> \"Fetching content needs Botling 3.\"", async () => {
    const ref = {
      owner: SERVER_A,
      id: sha256Id(Buffer.from("anything")),
      entry: { stream: STREAM_LOCAL, seq: 1 },
    };

    const hNone = await createHarness({ contentMode: "none" });
    cleanups.push(hNone.cleanup);
    await expect(hNone.api.content.fetch(ref)).rejects.toThrow("Fetching content needs Botling 3.");

    const hReadOnly = await createHarness({ contentMode: "read-only" });
    cleanups.push(hReadOnly.cleanup);
    await expect(hReadOnly.api.content.fetch(ref)).rejects.toThrow("Fetching content needs Botling 3.");
  });
});

describe("copyChecked copies only the file the server checked", () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const setUp = (size: number) => {
    const dir = mkdtempSync(join(tmpdir(), "copy-checked-"));
    roots.push(dir);
    const path = join(dir, "source.bin");
    writeFileSync(path, makeBytes("source", size));
    const file: MessageOf<"content.file"> = { t: "content.file", req: "r", id: sha256Id(Buffer.from("x")) as MessageOf<"content.file">["id"], path, type: "application/octet-stream", pin: "path", sig: statSig(path) };
    return { path, file, partial: join(dir, "copy.partial") };
  };
  /** Same size and inode, other bytes and mtime: only the signature's mtime tells it apart. */
  const rewriteSameSize = (path: string, size: number) => {
    writeFileSync(path, makeBytes("rewritten", size));
    utimesSync(path, 1_000_000, 1_000_000);
  };

  it("a file whose signature differs before the copy is refused without copying a byte", async () => {
    const { path, file, partial } = setUp(4096);
    rewriteSameSize(path, 4096);
    let chunks = 0;
    await expect(copyChecked(file, partial, () => { chunks++; })).rejects.toThrow("That file changed or is no longer there.");
    expect(chunks).toBe(0);
    expect(existsSync(partial)).toBe(false);
  });

  it("a file rewritten (same size) while it is copied is refused, never half old and half new", async () => {
    const size = 3 * MiB;
    const { path, file, partial } = setUp(size);
    let chunks = 0;
    await expect(copyChecked(file, partial, () => {
      if (++chunks === 1) rewriteSameSize(path, size);
    })).rejects.toThrow("That file changed or is no longer there.");
    expect(chunks).toBe(3);
  });

  it("the unchanged file is copied whole", async () => {
    const size = 2 * MiB + 7;
    const { path, file, partial } = setUp(size);
    await copyChecked(file, partial);
    expectSameBytes(readFileSync(partial), readFileSync(path));
  });

  it("is copied whole when a write takes only part of a chunk", async () => {
    const size = 2 * MiB + 7;
    const { path, file, partial } = setUp(size);
    const probe = await open(path, "r");
    const handles = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const write = handles.write as unknown as (this: FileHandle, buffer: Buffer, offset: number, length: number) => Promise<unknown>;
    vi.spyOn(handles, "write").mockImplementation(function (this: FileHandle, buffer: Buffer, offset: number, length: number) {
      return write.call(this, buffer, offset, Math.min(length, 4096));
    } as never);

    await copyChecked(file, partial);
    expectSameBytes(readFileSync(partial), readFileSync(path));
  });
});
