// chat.send from the phone, over the real 2.x core and the real intent runtime on a temp server.db (no agent: the head
// cannot be made, so a turn fails after its line was written). The phone is the session whose slots are `remote-v1`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Command } from "../../src/contract";
import { Core } from "../../src/core/server";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import type { CmdBody, LogId } from "../../src/protocol";
import { DbBotStores } from "../../src/server/botstore";
import { BotlingdEngine } from "../../src/server/botlingd-engine";
import { CoreEngine, IntentRuntime } from "../../src/server/intents";
import { phoneUploadsFolder, sweepUploads } from "../../src/server/intents/phone-uploads";
import { openServerStore, type ServerStore } from "../../src/server/store";

const EPOCH = "c".repeat(32);
const lives: Life[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const life of lives.splice(0)) await close(life);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function storeKey(dataDir: string, directory: string): string {
  const rel = relative(dataDir, directory).split(sep).join("/");
  if (rel === "main") return MAIN_BOT_ID;
  if (rel.startsWith("main/")) return `${MAIN_BOT_ID}/${rel.slice(5)}`;
  if (rel.startsWith("projects/")) return rel.slice("projects/".length);
  return rel || MAIN_BOT_ID;
}

interface Life { dataDir: string; server: ServerStore; stores: DbBotStores; core: Core; engine: CoreEngine; runtime: IntentRuntime; inc: LogId; n: Map<string, number> }

async function open(dataDir = mkdtempSync(join(tmpdir(), "botling-phone-"))): Promise<Life> {
  if (!roots.includes(dataDir)) roots.push(dataDir);
  const server = await openServerStore(dataDir);
  const stores = new DbBotStores(server);
  const engine = new CoreEngine({ dataDir });
  const { emit, deferTurn } = engine.coreOptions();
  const core = new Core({
    dataDir, emit, deferTurn, botStore: (directory) => stores.open(storeKey(dataDir, directory), directory),
    headConfig() { throw new Error("No agent allowed"); }, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0,
  });
  Reflect.set(core, "activated", true);
  engine.bind(core);
  // Through the wrapper botlingd itself runs, so nothing of the upload path is missing from it.
  const runtime = new IntentRuntime({ store: server, engine: new BotlingdEngine(engine) });
  await runtime.start();
  const reader = server.openReader();
  const serverId = String(reader.prepare("SELECT value FROM meta WHERE key = 'serverId'").get()!.value);
  const inc = String(reader.prepare("SELECT logId FROM streams WHERE stream = ?").get(`srv:${serverId}`)!.logId) as LogId;
  reader.close();
  const life = { dataDir, server, stores, core, engine, runtime, inc, n: new Map<string, number>() };
  lives.push(life);
  return life;
}

async function close(life: Life) {
  await life.runtime.idle();
  await life.core.shutdown();
  await life.runtime.scope.submit(() => undefined);
  await life.stores.durable();
  life.runtime.close();
  await life.stores.close();
  await life.server.close();
}

/** One `chat.send` (or other slot command) of `origin`; `n` given: a copy of an earlier slot. */
async function send(life: Life, cmd: Command, origin = "desktop", n = (life.n.get(origin) ?? 0) + 1): Promise<Record<string, unknown>> {
  life.n.set(origin, Math.max(n, life.n.get(origin) ?? 0));
  const body = { slot: { origin, originEpoch: EPOCH, target: `bot:${MAIN_BOT_ID}`, n }, floor: 1, inc: life.inc, cmd } as CmdBody;
  const status = await life.runtime.receive(body, { scope: "local" });
  if (status.status !== "result") throw new Error(`expected a result, got ${status.status}`);
  await life.runtime.idle();
  return status.message.outcome as Record<string, unknown>;
}

interface Line { id: string; role: string; text: string; attachments?: Array<{ url: string; kind: string }> }
interface MainBot { lines(): readonly Line[]; profile: { folder: string } }
const mainBot = (life: Life): MainBot => Reflect.get(life.core, "bot").call(life.core, MAIN_BOT_ID);
const userLines = (life: Life) => mainBot(life).lines().filter((line) => line.role === "user");

/** A file the desktop user left waiting in the input box, through the window's own command. */
async function leaveWaiting(life: Life): Promise<void> {
  const file = join(life.dataDir, "waiting.txt");
  writeFileSync(file, "not sent yet");
  await life.engine.run({ type: "files.add", botId: MAIN_BOT_ID, paths: [file] });
  expect(life.core.pendingFiles(MAIN_BOT_ID)).toBe(1);
}

describe("the desktop's waiting files", () => {
  it("stay in the input box when the phone sends a text", async () => {
    const life = await open();
    await leaveWaiting(life);
    expect(await send(life, { type: "chat.send", botId: MAIN_BOT_ID, text: "from the phone" }, "remote-v1")).toMatchObject({ kind: "applied" });
    expect(userLines(life).map((line) => [line.text, line.attachments?.length ?? 0])).toEqual([["from the phone", 0]]);
    expect(life.core.pendingFiles(MAIN_BOT_ID)).toBe(1);
  }, 60_000);
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg body")]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png body")]);

/** What the host agent leaves for botlingd: `<data>/remote-uploads/<uploadId>`. */
function upload(life: Life, uploadId: string, bytes: Buffer = JPEG): string {
  const path = join(phoneUploadsFolder(life.dataDir), uploadId);
  writeFileSync(path, bytes, { mode: 0o600 });
  return path;
}

const chat = (text: string, uploads?: Array<{ uploadId: string; name: string }>): Command =>
  ({ type: "chat.send", botId: MAIN_BOT_ID, text, ...(uploads ? { uploads } : {}) });
const attached = (line: Line) => (line.attachments ?? []).map((file) => fileURLToPath(file.url));
/** The error lines botlingd itself wrote (what a phone reads of a turn that never started). */
const errorLines = (life: Life) => {
  const db = life.server.openReader();
  try {
    return db.prepare("SELECT body FROM entries WHERE stream = ? AND kind = 'message.added' ORDER BY seq").all(`bot:${MAIN_BOT_ID}`)
      .map((row) => (JSON.parse(String(row.body)) as { message: { role: string; text: string } }).message)
      .filter((message) => message.role === "error").map((message) => message.text);
  } finally { db.close(); }
};
const turnErrors = (life: Life) => {
  const db = life.server.openReader();
  try {
    return db.prepare("SELECT body FROM entries WHERE stream = ? AND kind = 'turn.finished' ORDER BY seq").all(`bot:${MAIN_BOT_ID}`)
      .map((row) => String((JSON.parse(String(row.body)) as { error?: string }).error ?? ""));
  } finally { db.close(); }
};

describe("chat.send with uploads", () => {
  it("attaches the phone's pictures without text, keeps the upload and the desktop's waiting file", async () => {
    const life = await open();
    await leaveWaiting(life);
    const first = upload(life, "upload-0001");
    upload(life, "upload-0002", PNG);
    const cmd = chat("", [{ uploadId: "upload-0001", name: "IMG 1.HEIC" }, { uploadId: "upload-0002", name: "shot.png" }]);
    expect(await send(life, cmd, "remote-v1")).toMatchObject({ kind: "applied" });
    const [line] = userLines(life);
    const [jpg, png] = attached(line!);
    expect(basename(jpg!)).toMatch(/^\d{8}-\d{6}-IMG 1\.jpg$/);
    expect(basename(png!)).toMatch(/^\d{8}-\d{6}-shot\.png$/);
    expect(readFileSync(jpg!)).toEqual(JPEG);
    expect(readFileSync(png!)).toEqual(PNG);
    expect(line!.attachments!.map((file) => file.kind)).toEqual(["image", "image"]);
    expect(life.core.pendingFiles(MAIN_BOT_ID)).toBe(1);
    expect(existsSync(first)).toBe(true);

    // The same slot again (a retry): the first answer, no second line or copy.
    expect(await send(life, cmd, "remote-v1", 1)).toMatchObject({ kind: "applied" });
    expect(userLines(life)).toHaveLength(1);
    expect(readdirSync(join(jpg!, ".."))).toHaveLength(2);
  }, 60_000);

  it("leaves the waiting file when the desktop's send brings uploads, and takes it on a plain desktop send", async () => {
    const life = await open();
    await leaveWaiting(life);
    upload(life, "upload-0001");
    // A name that is only dots before its extension still ends in ".jpg" (else it is not sent as a picture).
    await send(life, chat("with upload", [{ uploadId: "upload-0001", name: "..jpg" }]));
    expect(userLines(life).map((line) => attached(line).length)).toEqual([1]);
    expect(basename(attached(userLines(life)[0]!)[0]!)).toMatch(/^\d{8}-\d{6}-picture\.jpg$/);
    expect(userLines(life)[0]!.attachments![0]!.kind).toBe("image");
    expect(life.core.pendingFiles(MAIN_BOT_ID)).toBe(1);
    expect(await send(life, chat(""))).toMatchObject({ kind: "applied" });
    expect(attached(userLines(life)[1]!).map((path) => basename(path))).toEqual([expect.stringMatching(/waiting\.txt$/)]);
    expect(life.core.pendingFiles(MAIN_BOT_ID)).toBe(0);
  }, 60_000);

  it("refuses the whole send for an empty phone message or any upload that is missing or not allowed", async () => {
    const life = await open();
    await leaveWaiting(life);
    const folder = phoneUploadsFolder(life.dataDir);
    upload(life, "upload-good");
    upload(life, "upload-text", Buffer.from("#!/bin/sh"));
    upload(life, "upload-huge", Buffer.concat([JPEG, Buffer.alloc(2 * 1024 * 1024)]));
    const outside = join(life.dataDir, "outside-pic");
    writeFileSync(outside, JPEG);
    symlinkSync(outside, join(folder, "upload-link"));
    mkdirSync(join(folder, "upload-folder"));
    execFileSync("mkfifo", [join(folder, "upload-fifo")]);

    expect(await send(life, chat("  "), "remote-v1")).toMatchObject({ kind: "refused" });
    for (const uploadId of ["upload-gone", "../outside-pic", "upload-text", "upload-huge", "upload-link", "upload-folder", "upload-fifo"]) {
      const outcome = await send(life, chat("look", [{ uploadId: "upload-good", name: "a.jpg" }, { uploadId, name: "b.jpg" }]), "remote-v1");
      expect(outcome, uploadId).toMatchObject({ kind: "refused", detail: expect.stringContaining("nothing was sent") });
    }
    const five = Array.from({ length: 5 }, () => ({ uploadId: "upload-good", name: "a.jpg" }));
    expect(await send(life, chat("five", five), "remote-v1")).toMatchObject({ kind: "refused" });
    // The upload folder itself swapped for a symlink: nothing in it is taken.
    renameSync(folder, `${folder}-real`);
    symlinkSync(`${folder}-real`, folder);
    expect(await send(life, chat("swapped", [{ uploadId: "upload-good", name: "a.jpg" }]), "remote-v1")).toMatchObject({ kind: "refused" });
    rmSync(folder);
    renameSync(`${folder}-real`, folder);
    // An engine that cannot check uploads refuses the send rather than dropping the pictures.
    Object.assign(life.engine, { checkUploads: undefined });
    expect(await send(life, chat("no resolver", [{ uploadId: "upload-good", name: "a.jpg" }]), "remote-v1")).toMatchObject({ kind: "refused" });
    expect(userLines(life)).toEqual([]);
    expect(life.core.pendingFiles(MAIN_BOT_ID)).toBe(1);
    // The core without botlingd's resolver refuses too, instead of dropping the pictures.
    await expect(life.engine.run(chat("direct", [{ uploadId: "upload-good", name: "a.jpg" }]))).rejects.toMatchObject({ code: "bad_request" });
  }, 60_000);

  it("a send queued before a restart attaches its picture once; one whose upload is gone by then fails", async () => {
    const first = await open();
    first.runtime.worker.close();
    upload(first, "upload-kept");
    const lost = upload(first, "upload-lost");
    const kept = chat("kept", [{ uploadId: "upload-kept", name: "a.jpg" }]);
    expect(await send(first, kept, "remote-v1")).toMatchObject({ kind: "applied" });
    expect(await send(first, chat("lost", [{ uploadId: "upload-lost", name: "b.jpg" }]), "remote-v1")).toMatchObject({ kind: "applied" });
    rmSync(lost);
    lives.splice(lives.indexOf(first), 1);
    await close(first);

    const second = await open(first.dataDir);
    await second.runtime.idle();
    await second.runtime.scope.submit(() => undefined);
    expect(await send(second, kept, "remote-v1", 1)).toMatchObject({ kind: "applied" });
    expect(userLines(second).map((line) => [line.text, attached(line).length])).toEqual([["kept", 1], ["lost", 0]]);
    expect(turnErrors(second).join("\n")).toContain("nothing was sent");
    expect(errorLines(second).join("\n")).toContain("nothing was sent");
  }, 60_000);

  it("fails the turn when a picture cannot be saved", async () => {
    const life = await open();
    upload(life, "upload-0001");
    const { folder } = mainBot(life).profile;
    mkdirSync(folder, { recursive: true });
    rmSync(join(folder, "attachments"), { recursive: true, force: true });
    writeFileSync(join(folder, "attachments"), "in the way");
    await send(life, chat("see this", [{ uploadId: "upload-0001", name: "a.jpg" }]), "remote-v1");
    await life.runtime.scope.submit(() => undefined);
    expect(turnErrors(life).join("\n")).toContain("could not be saved");
  }, 60_000);

  it("cleans uploads by age only", () => {
    const root = mkdtempSync(join(tmpdir(), "botling-sweep-"));
    roots.push(root);
    const folder = phoneUploadsFolder(root);
    sweepUploads(folder);
    writeFileSync(join(folder, "old"), "x");
    writeFileSync(join(folder, "new"), "x");
    const then = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(join(folder, "old"), then, then);
    sweepUploads(folder);
    expect(readdirSync(folder)).toEqual(["new"]);

    // A symlink where the folder should be: what it points at is left alone.
    const elsewhere = join(root, "elsewhere");
    renameSync(folder, elsewhere);
    utimesSync(join(elsewhere, "new"), then, then);
    symlinkSync(elsewhere, folder);
    sweepUploads(folder);
    expect(readdirSync(elsewhere)).toEqual(["new"]);
  });
});
