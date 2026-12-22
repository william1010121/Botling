// chat.send from the phone, over the real 2.x core and the real intent runtime on a temp server.db (no agent: the head
// cannot be made, so a turn fails after its line was written). The phone is the session whose slots are `remote-v1`.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Command } from "../../src/contract";
import { Core } from "../../src/core/server";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import type { CmdBody, LogId } from "../../src/protocol";
import { DbBotStores } from "../../src/server/botstore";
import { CoreEngine, IntentRuntime } from "../../src/server/intents";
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

async function open(): Promise<Life> {
  const dataDir = mkdtempSync(join(tmpdir(), "botling-phone-"));
  roots.push(dataDir);
  const server = await openServerStore(dataDir);
  const stores = new DbBotStores(server);
  const engine = new CoreEngine();
  const { emit, deferTurn } = engine.coreOptions();
  const core = new Core({
    dataDir, emit, deferTurn, botStore: (directory) => stores.open(storeKey(dataDir, directory), directory),
    headConfig() { throw new Error("No agent allowed"); }, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0,
  });
  (core as unknown as { activated: boolean }).activated = true;
  engine.bind(core);
  const runtime = new IntentRuntime({ store: server, engine });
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
const userLines = (life: Life) => (life.core as unknown as { bot(id: string): { lines(): readonly Line[] } }).bot(MAIN_BOT_ID).lines().filter((line) => line.role === "user");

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
