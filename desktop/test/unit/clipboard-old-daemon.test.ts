// An app update can leave the older botlingd running. Its strict `files.add` has no `clipboard`, so it would answer
// such a frame with `bye` and be sent it again from the outbox after every reconnect: the window must never send one.
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { BotId } from "../../src/contract/views";
import { OLD_SERVICE_MESSAGE } from "../../src/contract/clipboard-image";
import type { Command } from "../../src/contract";
import { FeLink, MemoryFeStorage, type FeStorage } from "../../src/fe-link";
import { ServerClient } from "../../src/main-v3/server-client";
import { attachAnswer } from "../../src/main/editor-host";
import { decodeFrame, encodeFrame, WELCOME_CLIPBOARD_FILES, type Message } from "../../src/protocol";
import { FakeClock, FakeServer, flush, react, SERVER_ID, SRV_STREAM } from "./fe-link-harness";

/** `files.add` as the botlingd before staged files checks it (main's contract/commands.ts, frozen). */
const OldFilesAdd = z.strictObject({ type: z.literal("files.add"), botId: BotId, paths: z.array(z.string().min(1).max(4_096)).min(1).max(50) });

const stagedFile: Command = { type: "files.add", botId: "b1", paths: ["/data/incoming/clipboard-aB3xK1/pasted.png"], clipboard: true };
const OLD = {}, NEW = { [WELCOME_CLIPBOARD_FILES]: 1 };

const clients: ServerClient[] = [];
afterEach(async () => { for (const client of clients.splice(0)) await client.stop(); });

async function open(views: Record<string, number>, storage: FeStorage = new MemoryFeStorage()) {
  const server = new FakeServer();
  server.views = views;
  const client = new ServerClient(
    { script: "/build/out/core/main.cjs", env: { BOTLING_APP_DATA_DIR: "/app-data" }, onEvent: () => {}, audit: () => {} },
    { dial: server.dial, storage: () => storage, clock: new FakeClock(), readToken: () => "t".repeat(32), feVersion: "3.0.0" },
  );
  clients.push(client);
  client.start();
  await client.ready();
  await flush();
  const filesAdds = () => server.received.flatMap((m) => (m.t === "cmd" && m.cmd.type === "files.add" ? [m.cmd] : []));
  return { server, client, filesAdds };
}

const stored = async (storage: FeStorage) => (await storage.load()).outbox;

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
