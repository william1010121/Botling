// An app update can leave the older botlingd running. Its strict `files.add` has no `clipboard`, so it would answer
// such a frame with `bye` and be sent it again from the outbox after every reconnect: the window must never send one.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { BotId } from "../../src/contract/views";
import { OLD_SERVICE_MESSAGE } from "../../src/contract/clipboard-image";
import type { Command } from "../../src/contract";
import { FeLink, MemoryFeStorage, type FeStorage } from "../../src/fe-link";
import { OLD_SERVER_COMMAND_MESSAGE, oldServerRefusal } from "../../src/main-v3/adapter-types";
import { ServerClient } from "../../src/main-v3/server-client";
import { DataDirLock } from "../../src/core/store/data-dir-lock";
import { attachAnswer } from "../../src/main/editor-host";
import { decodeFrame, encodeFrame, WELCOME_CLIPBOARD_FILES, WELCOME_ENGINE_UPDATES, type Message } from "../../src/protocol";
import { FakeClock, FakeServer, flush, react, SERVER_ID, SRV_STREAM } from "./fe-link-harness";

/** `files.add` as the botlingd before staged files checks it (main's contract/commands.ts, frozen). */
const OldFilesAdd = z.strictObject({ type: z.literal("files.add"), botId: BotId, paths: z.array(z.string().min(1).max(4_096)).min(1).max(50) });

const stagedFile: Command = { type: "files.add", botId: "b1", paths: ["/data/incoming/clipboard-aB3xK1/pasted.png"], clipboard: true };
const OLD = {}, NEW = { [WELCOME_CLIPBOARD_FILES]: 1 };

const clients: ServerClient[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.stop();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A data folder whose lock a live botlingd of `version` holds. */
function dataDirHeldBy(version: string, dir = mkdtempSync(join(tmpdir(), "blold-"))): string {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  cleanups.push(() => { child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  expect(new DataDirLock(dir, { pid: child.pid!, app: "botlingd", version }).claim()).toEqual({ ok: true });
  return dir;
}

async function open(views: Record<string, number>, storage: FeStorage = new MemoryFeStorage(), dir = "/app-data", env: Record<string, string> = {}) {
  const server = new FakeServer();
  server.views = views;
  const clock = new FakeClock();
  const client = new ServerClient(
    { script: "/build/out/core/main.cjs", env: { BOTLING_APP_DATA_DIR: dir, ...(dir === "/app-data" ? {} : { BOTLING_SERVER_DATA_DIR: dir }), ...env }, onEvent: () => {}, audit: () => {} },
    { dial: server.dial, storage: () => storage, clock, readToken: () => "t".repeat(32), feVersion: "3.0.0" },
  );
  clients.push(client);
  client.start();
  await client.ready();
  await flush();
  const filesAdds = () => server.received.flatMap((m) => (m.t === "cmd" && m.cmd.type === "files.add" ? [m.cmd] : []));
  return { server, client, filesAdds, clock };
}

const stored = async (storage: FeStorage) => (await storage.load()).items;

it("never stores or sends a staged file for a server that did not announce it, and later commands still go", async () => {
  const storage = new MemoryFeStorage();
  const { client, filesAdds, server } = await open(OLD, storage);
  const answer = client.request(stagedFile);
  await flush();
  expect(filesAdds()).toEqual([]);
  expect(await stored(storage)).toEqual([]);
  const refused = await answer;
  expect(refused).toMatchObject({ ok: false, error: { message: OLD_SERVICE_MESSAGE } });
  expect(attachAnswer(refused)).toBe(OLD_SERVICE_MESSAGE);
  await expect(client.request(react("m1"))).resolves.toMatchObject({ ok: true });
  expect(server.applied.map((a) => (a.cmd as Command).type)).toEqual(["chat.react"]);
});

it("the + button's files.add is one an older server accepts", async () => {
  const { client, filesAdds } = await open(OLD);
  await expect(client.request({ type: "files.add", botId: "b1", paths: ["/home/u/shot.png"] })).resolves.toMatchObject({ ok: true });
  expect(filesAdds()).toHaveLength(1);
  expect(OldFilesAdd.safeParse(filesAdds()[0]).success).toBe(true);
  expect(OldFilesAdd.safeParse(stagedFile).success).toBe(false);
});

it("sends a staged file as before to a server that announces it", async () => {
  const { client, filesAdds } = await open(NEW);
  await expect(client.request(stagedFile)).resolves.toMatchObject({ ok: true });
  expect(filesAdds()).toEqual([stagedFile]);
});

it("a staged file left in the outbox is set aside, not sent, when the server now running is older", async () => {
  const storage = new MemoryFeStorage();
  // Kept by a window whose newer server went away before the command was written.
  const away = new FakeServer();
  away.refuse = true;
  const before = await FeLink.open({ storage, dial: away.dial, deviceId: "desktop", feVersion: "3.0.0", clock: new FakeClock() });
  await before.submit("bot:b1", stagedFile);
  await before.stop();

  const { client, filesAdds, server } = await open(OLD, storage);
  await expect(client.request(react("m1"))).resolves.toMatchObject({ ok: true });
  expect(filesAdds()).toEqual([]);
  expect(server.applied.map((a) => (a.cmd as Command).type)).toEqual(["chat.react"]);
  expect((await stored(storage)).filter((item) => item.state !== "not sent")).toEqual([]);
});

it("a welcome reads with and without the key (the schema of `views` is an open record)", () => {
  for (const views of [OLD, NEW, { ...NEW, somethingLater: 1 }]) {
    const welcome: Message = { t: "welcome", serverId: SERVER_ID, protocol: { min: 1, max: 1 }, minFeVersion: "3.0.0", rosterDigest: null, servers: [], next: { [SRV_STREAM]: 1 }, views };
    const frame = encodeFrame(welcome, "server", { local: true });
    expect(frame.ok && decodeFrame(frame.text, "server", { local: true })).toMatchObject({ ok: true, message: { views } });
  }
});

// A 3.x botlingd left running (main/old-server.ts keeps it while it has work): the window polls `devInstall.view`.
it("asks a 3.x server nothing it would drop the connection for, and still asks it what it knows", async () => {
  const { client, server } = await open(OLD, new MemoryFeStorage(), dataDirHeldBy("3.0.0-m1"));
  const asked = () => server.received.flatMap((m) => (m.t === "req" || m.t === "cmd" ? [m.cmd.type] : []));
  for (const cmd of [{ type: "devInstall.view" }, { type: "waits.view", botId: "b1", peek: true }] as Command[]) {
    await expect(client.request(cmd)).resolves.toMatchObject({ ok: false, error: { message: OLD_SERVER_COMMAND_MESSAGE } });
    await expect(client.ask(cmd)).rejects.toThrow(OLD_SERVER_COMMAND_MESSAGE);
    expect(asked()).not.toContain(cmd.type);
  }
  void client.request({ type: "settings.get" });
  await flush();
  expect(asked()).toContain("settings.get");
});

it("asks a server of this release as before, also one whose welcome names no view", async () => {
  const { client, server } = await open(OLD, new MemoryFeStorage(), dataDirHeldBy("4.0.0"));
  void client.request({ type: "devInstall.view" });
  await flush();
  expect(server.received.some((m) => m.t === "req" && m.cmd.type === "devInstall.view")).toBe(true);
});

it("asks only a server that says it knows `doctor.update`, and keeps none for later: 4.0.0 would end the link on it after every reconnect", async () => {
  const update: Command = { type: "doctor.update", tool: "claude" };
  const storage = new MemoryFeStorage();
  const old = await open({ ...NEW, uploads: 1 }, storage, dataDirHeldBy("4.0.0"));
  await expect(old.client.request(update)).resolves.toMatchObject({ ok: false, error: { message: OLD_SERVER_COMMAND_MESSAGE } });
  expect(old.server.received.some((m) => m.t === "cmd" && m.cmd.type === "doctor.update")).toBe(false);
  expect(await stored(storage)).toEqual([]);
  const now = await open({ [WELCOME_ENGINE_UPDATES]: 1 });
  await expect(now.client.request(update)).resolves.toMatchObject({ ok: true });
  expect(now.server.applied.map((a) => (a.cmd as Command).type)).toEqual(["doctor.update"]);
});

it("hands on what the server attached now said in its welcome, and nothing without a link", async () => {
  const { client } = await open({ [WELCOME_ENGINE_UPDATES]: 1 });
  expect(client.views).toEqual({ [WELCOME_ENGINE_UPDATES]: 1 });
  await client.stop();
  expect(client.views).toBeNull();
});

const peek: Command = { type: "waits.view", botId: "b1", peek: true };

it("asks `waits.view` no more of a release that ended the link on it, and asks the next release again", async () => {
  const dir = dataDirHeldBy("4.0.0");
  const { client, server, clock } = await open(OLD, new MemoryFeStorage(), dir);
  let knowsWaits = false;
  server.onMessage = (m) => {
    if (m.t !== "req") return;
    // A 4.0.0 built before `waits.view`: it cannot read the frame, says bye and closes.
    if (m.cmd.type === "waits.view" && !knowsWaits) server.send({ t: "bye", reason: "malformed", detail: "cmd" });
    else server.send({ t: "res", req: m.req, ok: true, result: { waits: [] } });
  };
  const reattach = async () => { await flush(); clock.advance(10_000); await flush(); };
  await expect(client.ask(peek)).rejects.toThrow("the session ended");
  await reattach();
  expect(client.attachedBotlingd()).toBe("4.0.0");
  await expect(client.ask(peek)).rejects.toThrow(OLD_SERVER_COMMAND_MESSAGE);
  // Only that question: the server is asked everything else as before.
  await expect(client.ask({ type: "settings.get" })).resolves.toEqual({ waits: [] });
  // The right pane's own look is held back too.
  await expect(client.request(peek)).resolves.toMatchObject({ ok: false, error: { message: OLD_SERVER_COMMAND_MESSAGE } });
  expect(types(server).filter((type) => type === "waits.view")).toHaveLength(1);

  rmSync(join(dir, "core.lock"), { recursive: true, force: true });
  dataDirHeldBy("4.0.1", dir);
  knowsWaits = true;
  await expect(client.ask(peek)).resolves.toEqual({ waits: [] });
});

it("goes on asking `waits.view` after a refusal that was answered, or a link another question ended", async () => {
  const { client, server, clock } = await open(OLD, new MemoryFeStorage(), dataDirHeldBy("4.0.0"));
  server.onMessage = (m) => {
    if (m.t !== "req") return;
    if (m.cmd.type === "settings.get") server.send({ t: "bye", reason: "closing" });
    else server.send({ t: "res", req: m.req, ok: false, error: { code: "conflict", message: "not yet" } });
  };
  await expect(client.ask(peek)).rejects.toThrow("not yet");
  await expect(client.ask({ type: "settings.get" })).rejects.toThrow("the session ended");
  await flush();
  clock.advance(10_000);
  await flush();
  await expect(client.ask(peek)).rejects.toThrow("not yet");
  expect(types(server).filter((type) => type === "waits.view")).toHaveLength(2);
});

/** A command added since 3.x that takes a slot. */
const newSlot: Command = { type: "bot.alwaysAllowed.remove", botId: "b1", entry: "Bash(ls:*)" };
const types = (server: FakeServer) => server.received.flatMap((m) => (m.t === "req" || m.t === "cmd" ? [m.cmd.type] : []));

it("refuses a newer command that takes a slot before the outbox keeps it", async () => {
  const storage = new MemoryFeStorage();
  const { client, server } = await open(OLD, storage, dataDirHeldBy("3.0.0-m1"));
  await expect(client.request(newSlot)).resolves.toMatchObject({ ok: false, error: { message: OLD_SERVER_COMMAND_MESSAGE } });
  expect(await stored(storage)).toEqual([]);
  expect(types(server)).not.toContain(newSlot.type);
});

it("sets aside a newer command left in the outbox when the server now running is a 3.x one", async () => {
  const storage = new MemoryFeStorage();
  const away = new FakeServer();
  away.refuse = true;
  const before = await FeLink.open({ storage, dial: away.dial, deviceId: "desktop", feVersion: "3.0.0", clock: new FakeClock() });
  await before.submit("bot:b1", newSlot);
  await before.stop();

  const { client, server } = await open(OLD, storage, dataDirHeldBy("3.0.0-m1"));
  await expect(client.request(react("m1"))).resolves.toMatchObject({ ok: true });
  expect(types(server)).not.toContain(newSlot.type);
});

it("reads the release only for a welcome that names no view", () => {
  let reads = 0;
  const release = () => { reads += 1; return "3.0.0-m1"; };
  expect(oldServerRefusal({ type: "devInstall.view" }, NEW, release)).toBeNull();
  expect(oldServerRefusal({ type: "devInstall.view" }, null, release)).toBeNull();
  expect(oldServerRefusal({ type: "settings.get" }, OLD, release)).toBeNull();
  expect(reads).toBe(0);
  expect(oldServerRefusal({ type: "devInstall.view" }, OLD, release)).toBe(OLD_SERVER_COMMAND_MESSAGE);
});

it("does not judge a server at a socket set by hand by this folder's lock", async () => {
  const dir = dataDirHeldBy("3.0.0-m1");
  const { client, server } = await open(OLD, new MemoryFeStorage(), dir, { BOTLING_SERVER_SOCKET: join(dir, "elsewhere.sock") });
  void client.request({ type: "devInstall.view" });
  await flush();
  expect(types(server)).toContain("devInstall.view");
  expect(client.attachedBotlingd()).toBeNull();
});

it("names the attached botlingd's release only while attached", async () => {
  const { client, server } = await open(OLD, new MemoryFeStorage(), dataDirHeldBy("4.0.0"));
  expect(client.attachedBotlingd()).toBe("4.0.0");
  server.refuse = true;
  server.kill();
  await flush();
  expect(client.attachedBotlingd()).toBeNull();
});

it("asks the server itself, and says so when no link is open", async () => {
  const unopened = new ServerClient({ script: "/build/out/core/main.cjs", env: { BOTLING_APP_DATA_DIR: "/app-data" }, onEvent: () => {}, audit: () => {} });
  await expect(unopened.ask({ type: "chat.snapshot" })).rejects.toThrow(/not open/);
  const { client, server } = await open(NEW);
  void client.ask({ type: "chat.snapshot" }).catch(() => {});
  await flush();
  expect(types(server)).toContain("chat.snapshot");
});
