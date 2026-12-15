// M5-08a: Plugin API `content.read(ref, offset, length)` across Web/host/src/api.ts, Core/Plugins, and
// server/content/plugin-read.ts (local ContentService + peer PeerContent with LOCAL_WINDOW, D69).
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Host, type BotlingApi, type HostPluginSpec } from "../../../Web/host/src/host";
import { type EntryRef, type StreamId } from "../../src/protocol";
import type { HostCommand, HostHandlers } from "../../src/core/plugins/host-client";
import { testSealer } from "../../src/core/plugins/secrets";
import { Core, type CoreOptions } from "../../src/core/server";
import { ContentService, type LineLike } from "../../src/server/content";
import { PluginContentRead } from "../../src/server/content/plugin-read";
import { ensureStream } from "../../src/server/log";
import { openServerStore, type ServerStore } from "../../src/server/store";
import { expectSameBytes, tempDir, until } from "../helpers";

const MiB = 1024 * 1024;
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
  core: Core;
  api: BotlingApi;
  storeA: ServerStore;
  serviceA: ContentService;
  cleanup: () => Promise<void>;
}

async function createHarness(options: { withContent?: boolean } = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "plugin-content-read-"));
  const dataA = join(root, "server-a");
  const coreDir = tempDir("plugin-content-core");
  mkdirSync(dataA, { recursive: true });

  const storeA = await openServerStore(dataA);
  await storeA.submit((db) => ensureStream(db, STREAM_LOCAL));

  const serviceA = new ContentService({
    store: storeA,
    dataDir: dataA,
    serverId: SERVER_A,
  });
  const realRead = new PluginContentRead({
    serverId: SERVER_A,
    service: serviceA,
  });

  writePlugin(coreDir, "reader");
  let capturedApi!: BotlingApi;
  let handlers!: HostHandlers;
  const host = new Host(
    (msg) => handlers.data(JSON.stringify(msg) + "\n"),
    async (_spec: HostPluginSpec) => (api: BotlingApi) => {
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
    ...(options.withContent === false
      ? {}
      : {
          content: {
            read: async (ref, offset, length) => {
              return realRead.read(ref, offset, length);
            },
          },
        }),
  };

  const core = new Core(coreOpts);
  await core.plugins.start();
  await until(() => Boolean(capturedApi));

  return {
    root,
    core,
    api: capturedApi,
    storeA,
    serviceA,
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

describe("M5-08a: plugin API content.read(ref, offset, length)", () => {
  it("1. a local reference: read 0..1024 equals the file's first KiB, and past-end reads stop at EOF", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const data = makeBytes("local-1", 4096);
    const file = join(h.root, "sample.pdf");
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l1", file);
    const ref = { owner: SERVER_A, id, entry };

    const firstKib = await h.api.content.read(ref, 0, 1024);
    expect(firstKib).toBeInstanceOf(Uint8Array);
    expectSameBytes(firstKib, data.subarray(0, 1024));

    const tail = await h.api.content.read(ref, 3500, 2000);
    expectSameBytes(tail, data.subarray(3500));

    const pastEnd = await h.api.content.read(ref, 4096, 1024);
    expect(pastEnd.byteLength).toBe(0);
  });

  it("1b. the file changes on disk -> the next read gets the bytes as they are now; deleted -> refused", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const data = makeBytes("local-path-pin", 4096);
    const file = join(h.root, "big.mp4");
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l-path", file);
    const ref = { owner: SERVER_A, id, entry };

    expectSameBytes(await h.api.content.read(ref, 0, 512), data.subarray(0, 512));
    truncateSync(file, 100);
    expectSameBytes(await h.api.content.read(ref, 0, 512), data.subarray(0, 100));
    unlinkSync(file);
    await expect(h.api.content.read(ref, 0, 512)).rejects.toThrow("That file changed or is no longer there.");
  });

  it("2. a wrong entry for that id -> \"That content is not referenced there.\"", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const data = makeBytes("local-wrong-entry", 2048);
    const file = join(h.root, "doc.pdf");
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l2", file);

    await expect(h.api.content.read({ owner: SERVER_B, id, entry }, 0, 1024)).rejects.toThrow("not reachable");
    await expect(
      h.api.content.read({ owner: SERVER_A, id, entry: { stream: entry.stream, seq: entry.seq + 99 } }, 0, 1024),
    ).rejects.toThrow("That content is not referenced there.");

    await expect(
      h.api.content.read({ owner: SERVER_A, id: sha256Id(Buffer.from("other")), entry }, 0, 1024),
    ).rejects.toThrow("That content is not referenced there.");
  });

  it("4. 2.x core options without world.content -> \"Reading content needs Botling 3.\"", async () => {
    const h = await createHarness({ withContent: false });
    cleanups.push(h.cleanup);
    const ref = {
      owner: SERVER_A,
      id: sha256Id(Buffer.from("anything")),
      entry: { stream: STREAM_LOCAL, seq: 1 },
    };
    await expect(h.api.content.read(ref, 0, 1024)).rejects.toThrow("Reading content needs Botling 3.");
  });

  it("5. length 0 -> empty; length 4 MiB -> allowed; length 5 MiB and negative/non-integer values -> refused", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const data = makeBytes("bounds", 4 * MiB + 100);
    const file = join(h.root, "large.mp4");
    writeFileSync(file, data);
    const { id, entry } = await postLine(h.serviceA, STREAM_LOCAL, BOT_LOCAL, "l5", file);
    const ref = { owner: SERVER_A, id, entry };

    const empty = await h.api.content.read(ref, 0, 0);
    expect(empty).toBeInstanceOf(Uint8Array);
    expect(empty.byteLength).toBe(0);

    const fourMib = await h.api.content.read(ref, 0, 4 * MiB);
    expectSameBytes(fourMib, data.subarray(0, 4 * MiB));

    await expect(h.api.content.read(ref, 0, 5 * MiB)).rejects.toThrow();
    await expect(h.api.content.read(ref, -1, 10)).rejects.toThrow();
    await expect(h.api.content.read(ref, 0, -1)).rejects.toThrow();
    await expect(h.api.content.read(ref, 1.5, 10)).rejects.toThrow();
    await expect(h.api.content.read(ref, 0, 1.5)).rejects.toThrow();
  });
});
