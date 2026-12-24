// A line's component cards for a paired device (src/remote/chat-cards.ts through the gateway, docs/remote-v1.md
// "Component cards"), over a scripted botlingd: only what a card is drawn from leaves; a device reads and pins only the
// cards of a bot in its scope (checked again after every await); a pin request names a bot, a line and a place, never a
// component or a command; a snapshot is pinned only as the computer's picker would (live, by name). The real botlingd is
// in remote-cards-daemon.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { MAX_WIDGET_BYTES, type RemoteCard, type RemoteCardPin, type RemoteChat, type RemoteWidgetPart } from "../../src/remote/wire";
import type { PinAction, PinOutcome } from "../../src/remote/widgets";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";
import { until } from "../helpers";

const SECRET = "SECRET-";
/** A card as a line holds it, with everything a device must never get marked. */
function display(name: string, over: Record<string, unknown> = {}) {
  return { name, data: `{"n":1}`, at: null, command: null, folder: `/${SECRET}folder`, detail: `${SECRET}detail`, status: null, error: `${SECRET}error`, card: null, ...over };
}
const COMMAND = `${SECRET}command`;
const KEY = "card-pin-key-0001";

function setup(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-cards-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.templates.set("usage", "<div id=u></div>");
  daemon.templates.set("disk", "<div id=d></div>");
  daemon.templates.set("plain", "<div id=p></div>");
  const board: { pins: Array<Record<string, unknown>>; pinChoices: unknown[] } = { pins: [], pinChoices: [{ name: "usage", command: COMMAND }] };
  daemon.boards.set("B1", board);
  const lines = (displays: unknown[]) => daemon.chats.set("B1", [line("m1", "Six machines.", { displays } as never)]);
  lines([display("usage"), display("disk", { command: COMMAND }), display("plain")]);
  // The plugin, as far as these tests need it: it keeps the pins and unpins.
  daemon.pinAnswer = (action: PinAction): PinOutcome => {
    if (action.type === "pin") board.pins.push({ id: action.id, name: action.name ?? daemon.chats.get("B1")![0]!.displays![action.index!]!.name, display: display("x") });
    if (action.type === "unpin") board.pins = board.pins.filter((pin) => pin.id !== action.id);
    return { ok: true, result: { pinned: action.type === "pin" } };
  };
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
  const call = (op: string, args: Record<string, unknown>) => gateway.call(device.id, op, args);
  const at = (card: number, over: Record<string, unknown> = {}) => ({ botId: "B1", messageId: "m1", card, ...over });
  const pin = (card: number, on = true, key = KEY) => call("card.pin", at(card, { on, key }));
  return { devices, device, daemon, board, lines, call, at, pin };
}

function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code}`);
  return answer.result as T;
}
const code = (answer: CallResult): string => (answer.ok ? "ok" : answer.error.code);
const stateOf = (answer: CallResult) => resultOf<RemoteCardPin>(answer).state;

describe("remote v1 cards: what a device gets", () => {
  it("lists a line's cards by place, without what the computer draws nowhere or as buttons", async () => {
    const { call, lines, daemon } = setup();
    lines([display("usage", { at: 3 }), display("choices"), display("plain", { status: "empty", data: "null" }), display("disk", { at: 9_999 })]);
    daemon.chats.get("B1")!.push(line("u1", "mine", { role: "user", displays: [display("usage")] } as never));
    const chat = resultOf<RemoteChat>(await call("chat.read", { botId: "B1" }));
    expect(chat.lines.map((item) => item.cards)).toEqual([[
      { index: 0, name: "usage", at: 3, rev: expect.stringMatching(/^[\w-]{16}$/) },
      { index: 3, name: "disk", at: null, rev: expect.any(String) },
    ], undefined]);
    expect(JSON.stringify(chat)).not.toContain("SECRET");
  });

  it("reads a card's template, data and sizes; never its command, folder, detail or error", async () => {
    const { call, at, daemon } = setup();
    daemon.sizes.set("disk", ["4x2"]);
    const answers = [await call("card.read", at(0)), await call("card.read", at(1)), await call("card.read", at(2))];
    expect(answers.map((answer) => resultOf<RemoteCard>(answer))).toEqual([
      { name: "usage", pin: "live", state: "ok", template: expect.any(String), data: expect.any(String) },
      { name: "disk", pin: "card", state: "ok", template: expect.any(String), data: expect.any(String), sizes: ["4x2"] },
      { name: "plain", pin: "none", state: "ok", template: expect.any(String), data: expect.any(String) },
    ]);
    const card = resultOf<RemoteCard>(answers[0]!);
    for (const [part, hash, text] of [["template", card.template!, "<div id=u></div>"], ["data", card.data!, `{"n":1}`]] as const) {
      const answer = await call("card.part", at(0, { part, hash, offset: 0 }));
      answers.push(answer);
      expect(gunzipSync(Buffer.from(resultOf<RemoteWidgetPart>(answer).data, "base64")).toString()).toBe(text);
    }
    expect(JSON.stringify(answers)).not.toContain("SECRET");
  });

  it("says why a card cannot be drawn, and gives no content then", async () => {
    const { call, at, lines, daemon, board } = setup();
    daemon.templates.set("網頁預覽卡片", "<div></div>");
    lines([
      display("gone-one"), display("網頁預覽卡片"), display("usage", { data: "字".repeat(MAX_WIDGET_BYTES / 3 + 1) }),
      display("disk", { command: COMMAND, status: "approve", data: "null" }), display("disk", { command: COMMAND, status: "approve" }),
      display("disk", { command: COMMAND, status: "done", data: "null" }), display("usage", { images: { a: "x" } }),
    ]);
    const read = async (card: number) => resultOf<RemoteCard>(await call("card.read", at(card)));
    expect((await read(0)).state).toBe("gone");
    expect((await read(1)).state).toBe("computer");
    expect((await read(2)).state).toBe("large");
    expect(await read(3)).toEqual({ name: "disk", pin: "card", state: "approve" });
    expect(await read(4)).toMatchObject({ state: "approve", data: expect.any(String) });
    expect(await read(5)).toEqual({ name: "disk", pin: "card", state: "empty" });
    expect(await read(6)).toMatchObject({ state: "ok", pictures: true });
    for (const card of [0, 2]) expect(code(await call("card.part", at(card, { part: "data", hash: "a".repeat(16), offset: 0 })))).not.toBe("ok");
    daemon.boards.delete("B1");
    expect((await read(4)).pin).toBe("off");
    expect(board.pins).toEqual([]);
  });

  it("gives contents in pieces bound to their hash", async () => {
    const { call, at, lines } = setup();
    const data = JSON.stringify({ blob: randomBytes(300_000).toString("base64") });
    lines([display("usage", { data })]);
    const card = resultOf<RemoteCard>(await call("card.read", at(0)));
    const pieces: Buffer[] = [];
    let offset = 0, total = 1;
    while (offset < total) {
      const piece = resultOf<RemoteWidgetPart>(await call("card.part", at(0, { part: "data", hash: card.data, offset })));
      pieces.push(Buffer.from(piece.data, "base64"));
      offset += pieces.at(-1)!.length;
      total = piece.total;
    }
    expect(pieces.length).toBeGreaterThan(1);
    expect(gunzipSync(Buffer.concat(pieces)).toString()).toBe(data);
    lines([display("usage", { data: `{"new":1}` })]);
    expect(code(await call("card.part", at(0, { part: "data", hash: card.data, offset: 0 })))).toBe("changed");
  });

  it("finds a card in an older line by the line after it", async () => {
    const { call, at, daemon } = setup();
    for (let i = 0; i < 250; i++) daemon.chats.get("B1")!.push(line(`n${i}`, "later"));
    expect(code(await call("card.read", at(0)))).toBe("not_found");
    expect(resultOf<RemoteCard>(await call("card.read", at(0, { before: "n0" }))).name).toBe("usage");
  });
});

describe("remote v1 cards: scope", () => {
  const OPS = [["card.read", {}], ["card.part", { part: "data", hash: "a".repeat(16), offset: 0 }], ["card.pin", { on: true, key: KEY }]] as const;

  it("gives and pins nothing of a bot outside the device's scope", async () => {
    const { call, at, daemon } = setup({ bots: ["B2"], project: null });
    for (const [op, args] of OPS) expect(code(await call(op, at(0, args))), op).toBe("not_found");
    // The line is not found under a bot that does not have it.
    expect(code(await call("card.pin", { botId: "B2", messageId: "m1", card: 0, on: true, key: KEY }))).toBe("not_found");
    expect(daemon.pins).toEqual([]);
  });

  it("takes no component, pin or command from the device", async () => {
    const { call, at, daemon } = setup();
    for (const extra of [{ command: "rm" }, { name: "usage" }, { folder: "/" }, { id: "p1" }, { data: "{}" }, { refresh: "1m" }]) {
      expect(code(await call("card.pin", at(1, { on: true, key: KEY, ...extra }))), Object.keys(extra)[0]).toBe("bad_request");
    }
    for (const card of [-1, 20, 1.5, "0"]) expect(code(await call("card.read", at(card as number)))).toBe("bad_request");
    expect(daemon.pins).toEqual([]);
  });

  it("gives nothing to a device revoked while the chat was being read", async () => {
    for (const [op, args] of OPS) {
      const { call, at, daemon, devices, device } = setup();
      const held = gate();
      daemon.readGate = held.wait;
      const out = call(op, at(0, args));
      await until(() => daemon.gatedReads > 0);
      devices.revoke(device.id);
      held.open();
      expect(code(await out), op).toBe("revoked");
      expect(daemon.pins).toEqual([]);
    }
  });

  it("answers revoked for a device revoked while the plugin ran", async () => {
    const { pin, daemon, devices, device } = setup();
    const held = gate();
    daemon.pinGate = held.wait;
    const out = pin(0);
    await until(() => daemon.pins.length === 1);
    devices.revoke(device.id);
    held.open();
    expect(code(await out)).toBe("revoked");
  });

  it("answers revoked for a device revoked while the pin was being checked", async () => {
    const { pin, daemon, devices, device } = setup();
    const held = gate();
    const plugin = daemon.pinAnswer;
    daemon.pinAnswer = (action) => { daemon.readGate = held.wait; return plugin(action); };
    const out = pin(0);
    await until(() => daemon.gatedReads > 0);
    devices.revoke(device.id);
    held.open();
    expect(code(await out)).toBe("revoked");
  });
});

describe("remote v1 cards: pin", () => {
  it("pins a command's card from its line and a snapshot by name, as the computer does; never with a command", async () => {
    const { pin, daemon } = setup();
    expect(stateOf(await pin(1, true, "card-pin-key-disk"))).toBe("pinned");
    expect(stateOf(await pin(0))).toBe("pinned");
    const id = expect.stringMatching(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-8[0-9A-F]{3}-[0-9A-F]{12}$/);
    expect(daemon.pins.map((item) => item.action)).toEqual([
      { type: "pin", id, messageID: "m1", index: 1, refresh: "shown", minutes: 15 },
      { type: "pin", id, name: "usage", refresh: "shown", minutes: 15 },
    ]);
    expect(JSON.stringify(daemon.pins)).not.toContain("SECRET");
  });

  it("refuses a card with no command that the computer's picker does not offer, or with the Board off", async () => {
    const { pin, daemon, lines } = setup();
    expect(code(await pin(2))).toBe("not_found");
    lines([display("gone-one", { command: COMMAND })]);
    expect(code(await pin(0))).toBe("not_found");
    lines([display("usage")]);
    daemon.boards.delete("B1");
    expect(code(await pin(0))).toBe("not_found");
    expect(daemon.pins).toEqual([]);
  });

  it("makes one pin of a component: already pinned is said, a call sent again does nothing, and unpin takes it off", async () => {
    const { call, pin, daemon, board } = setup();
    expect(stateOf(await pin(0))).toBe("pinned");
    expect(stateOf(await pin(0))).toBe("pinned");
    expect(stateOf(await pin(0, true, "card-pin-key-0002"))).toBe("pinned");
    expect(daemon.pins).toHaveLength(1);
    expect(resultOf<RemoteChat>(await call("chat.read", { botId: "B1" }))).toMatchObject({ pinned: [{ name: "usage" }], widgets: { count: 1 } });
    expect(stateOf(await pin(0, false, "card-pin-key-0003"))).toBe("unpinned");
    expect(board.pins).toEqual([]);
    // The first call sent again does not pin it back.
    expect(stateOf(await pin(0))).toBe("pinned");
    expect(board.pins).toEqual([]);
    expect(code(await pin(1, true, KEY))).toBe("bad_request");
    expect(stateOf(await pin(0, false, "card-pin-key-0004"))).toBe("unpinned");
    expect(daemon.pins.map((item) => item.action.type)).toEqual(["pin", "unpin"]);
  });

  it("makes one pin of two taps under way at once", async () => {
    const { pin, daemon } = setup();
    const held = gate();
    daemon.pinGate = held.wait;
    const both = [pin(0, true, "card-pin-key-000a"), pin(0, true, "card-pin-key-000b")];
    await until(() => daemon.pins.length === 1);
    held.open();
    expect((await Promise.all(both)).map(stateOf)).toEqual(["pinned", "pinned"]);
    expect(daemon.pins).toHaveLength(1);
  });

  it("says a pin is waiting for its command to be allowed", async () => {
    const { call, board } = setup();
    board.pins.push({ id: "p1", name: "disk", display: display("disk", { command: COMMAND, status: "approve" }) });
    const chat = resultOf<RemoteChat>(await call("chat.read", { botId: "B1" }));
    expect(chat.pinned).toEqual([{ name: "disk", waits: true, id: expect.any(String) }]);
    expect(JSON.stringify(chat)).not.toContain("SECRET");
  });

  it("says what was not done or not answered, without the plugin's words", async () => {
    const { pin, daemon } = setup();
    daemon.pinAnswer = () => ({ ok: true, result: { pinned: false, error: `${SECRET}error` } });
    const refused = await pin(0);
    expect(stateOf(refused)).toBe("not_done");
    expect(JSON.stringify(refused)).not.toContain("SECRET");
    daemon.pinAnswer = () => ({ ok: false, code: "unconfirmed" });
    expect(stateOf(await pin(0))).toBe("unconfirmed");
    // Neither was kept by the key: it is asked again.
    expect(daemon.pins).toHaveLength(2);
    daemon.pinAnswer = () => ({ ok: false, code: "unavailable" });
    expect(code(await pin(0))).toBe("unavailable");
  });

  it("sends nothing while botlingd is away", async () => {
    const { pin, daemon } = setup();
    daemon.live = "offline";
    expect(code(await pin(0))).toBe("unavailable");
    expect(daemon.pins).toEqual([]);
  });
});
