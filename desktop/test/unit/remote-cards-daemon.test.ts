// Component cards on a real botlingd (out/server/main.cjs, fake engine, temp data folder) with the real botling.board:
// a reply with `<show>` tags as the core makes it reaches a paired device as cards, is read and pinned, and shows up in
// the bot's widgets. A device without the bot in its scope is refused. The device sends no command.
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryFeStorage } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, initHost, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import type { RemoteCard, RemoteCardPin, RemoteChat, RemoteWidgetPart, RemoteWidgets } from "../../src/remote/wire";
import { BotlingdProcess, mainBotOf, testRoot } from "../botlingd-harness";
import { writeLibrary } from "../fixtures/components";
import { until } from "../helpers";

const root = testRoot("remote-cards");
const closers: Array<() => unknown> = [];
afterAll(async () => { for (const close of closers.reverse()) await close(); });

function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code}`);
  return answer.result as T;
}

describe("remote v1 component cards on a real botlingd", () => {
  it("shows a reply's cards, pins them to the bot's widgets, and refuses a device without the bot", async () => {
    const data = join(root, "data");
    writeLibrary(data, ["status", "gitlog"]);
    const daemon = new BotlingdProcess(data);
    closers.push(() => daemon.stop("SIGKILL"));
    await daemon.ready();
    const MAIN = mainBotOf(data);

    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.socket }), token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    const stateDir = join(root, "remote");
    initHost(stateDir, { hostName: "test-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const pair = (scope: DeviceScope, name: string) => devices.completePairing(sha256hex(devices.createOffer(scope).secret), name, name[0]!.repeat(43))!;
    const phone = pair({ bots: "*", project: null }, "phone");
    const other = pair({ bots: ["00000000-0000-4000-8000-00000000FFFF"], project: null }, "other");
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(stateDir), daemon: port });
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const call = (op: string, args: Record<string, unknown>) => gateway.call(phone.id, op, args);
    const chat = async () => resultOf<RemoteChat>(await call("chat.read", { botId: MAIN }));

    // A snapshot of a component that has a command, and one that has none.
    await call("bots.list", {});
    expect(await call("chat.send", { botId: MAIN, text: `/say Here: <show name="gitlog">{"n":7}</show> and <show name="status">{"ok":true}</show>`, key: "cards-send-0001" })).toMatchObject({ ok: true });
    const reply = await until(async () => (await chat()).lines.find((item) => item.role === "bot" && item.cards?.length === 2 && item.state === "done"), { timeout: 30_000, every: 300, what: "the reply with its cards" });
    expect(reply.cards!.map((card) => card.name)).toEqual(["gitlog", "status"]);
    const at = (card: number) => ({ botId: MAIN, messageId: reply.id, card });

    for (const [op, args] of [["card.read", at(0)], ["card.part", { ...at(0), part: "data", hash: "a".repeat(16), offset: 0 }], ["card.pin", { ...at(0), on: true, key: "cards-pin-other" }]] as const) {
      expect(await gateway.call(other.id, op, args), op).toMatchObject({ ok: false, error: { code: "not_found" } });
    }

    const card = await until(async () => { const read = resultOf<RemoteCard>(await call("card.read", at(0))); return read.pin === "live" ? read : null; }, { timeout: 30_000, every: 300, what: "the picker's choice" });
    expect(card).toMatchObject({ name: "gitlog", state: "ok" });
    const data_ = resultOf<RemoteWidgetPart>(await call("card.part", { ...at(0), part: "data", hash: card.data, offset: 0 }));
    expect(gunzipSync(Buffer.from(data_.data, "base64")).toString()).toBe(`{"n":7}`);
    expect(resultOf<RemoteCard>(await call("card.read", at(1))).pin).toBe("none");
    expect((await chat()).widgets).toBeUndefined();

    expect(resultOf<RemoteCardPin>(await call("card.pin", { ...at(0), on: true, key: "cards-pin-0001" }))).toEqual({ state: "pinned" });
    const after = await chat();
    expect(after.widgets).toMatchObject({ count: 1 });
    // Its command is not allowed on the computer yet: pinned, and waiting, with nothing run.
    expect(after.pinned).toEqual([{ name: "gitlog", waits: true, id: expect.any(String) }]);
    const widgets = resultOf<RemoteWidgets>(await call("widgets.read", { botId: MAIN }));
    expect(widgets.items).toMatchObject([{ name: "gitlog", state: "approve" }]);
    expect(JSON.stringify([after, widgets, card])).not.toContain("printf");

    expect(resultOf<RemoteCardPin>(await call("card.pin", { ...at(0), on: false, key: "cards-pin-0002" }))).toEqual({ state: "unpinned" });
    expect((await chat()).widgets).toBeUndefined();

    // A command's own card, pinned from its line.
    expect(await call("chat.send", { botId: MAIN, text: `/say Run: <show name="gitlog"></show>`, key: "cards-send-0002" })).toMatchObject({ ok: true });
    const run = await until(async () => (await chat()).lines.find((item) => item.role === "bot" && item.id !== reply.id && item.cards?.length === 1 && item.state === "done"), { timeout: 30_000, every: 300, what: "the command card" });
    const runAt = { botId: MAIN, messageId: run.id, card: 0 };
    expect(resultOf<RemoteCard>(await call("card.read", runAt))).toEqual({ name: "gitlog", pin: "card", state: "approve" });
    expect(resultOf<RemoteCardPin>(await call("card.pin", { ...runAt, on: true, key: "cards-pin-0003" }))).toEqual({ state: "pinned" });
    expect((await chat()).pinned).toEqual([{ name: "gitlog", waits: true, id: expect.any(String) }]);
  }, 180_000);
});
