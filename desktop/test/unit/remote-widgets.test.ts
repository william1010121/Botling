// Pinned widgets for a paired device (src/remote/widgets.ts through the gateway, docs/remote-v1.md "Pinned widgets"),
// over a scripted botlingd: only the fields a widget is drawn from ever leave; a device reads and refreshes only the pins
// of a bot in its scope (checked again after every await); contents come in pieces bound to a hash; a refresh asks the
// plugin only for "shown" or a pin's ↻, never with a command, at most once in 30 s per pin and one at a time per device,
// and nothing is queued while botlingd is away. The real botlingd is in remote-widgets-daemon.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { MAX_D_BYTES, MAX_WIDGET_BYTES, type RemoteChat, type RemoteWidgetPart, type RemoteWidgetRefresh, type RemoteWidgets } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, gate } from "../remote-fakes";
import { until } from "../helpers";

const SECRET = "SECRET-";
/** A pin as botling.board publishes it, with everything a device must never get marked. */
function pin(id: string, name: string, over: Record<string, unknown> = {}, display: Record<string, unknown> = {}) {
  return {
    id, name, refresh: "shown", headline: `${SECRET}headline`, chip: { text: "3 open", tone: "warning" }, size: "2x2",
    display: {
      card: `pin/${id}`, name, data: `{"n":${JSON.stringify(id)}}`, status: "done", ranAt: "10:42",
      command: `${SECRET}command`, folder: `/${SECRET}folder`, detail: `${SECRET}detail`, error: `${SECRET}error`, ...display,
    },
    ...over,
  };
}

function setup(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-widgets-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.templates.set("usage", "<div id=u></div>");
  daemon.templates.set("disk", "<div id=d></div>");
  daemon.boards.set("B1", { pins: [pin("p1", "usage"), pin("p2", "disk", { refresh: "manual" })], floating: [`${SECRET}floating`], pinChoices: [{ name: `${SECRET}choice` }] });
  daemon.boards.set("B2", { pins: [pin("other", "usage")] });
  let time = 1_000_000;
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon, now: () => time });
  const call = (op: string, args: Record<string, unknown>) => gateway.call(device.id, op, args);
  return { devices, device, daemon, gateway, call, later: (ms: number) => { time += ms; } };
}

function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code}`);
  return answer.result as T;
}
const code = (answer: CallResult): string => (answer.ok ? "ok" : answer.error.code);

describe("remote v1 widgets: what a device gets", () => {
  it("says a bot has widgets only when one can be drawn", async () => {
    const { call, daemon } = setup();
    const widgets = async () => resultOf<RemoteChat>(await call("chat.read", { botId: "B1" })).widgets;
    expect(await widgets()).toEqual({ count: 2, tone: "warning" });
    daemon.boards.set("B1", { pins: [pin("p1", "gone-one")] });
    expect(await widgets()).toBeUndefined();
    for (const board of [undefined, null, "x", { pins: "x" }, { pins: [] }, { pins: [null, 3, { id: "p1" }] }]) {
      daemon.boards.set("B1", board);
      expect(await widgets()).toBeUndefined();
    }
  });

  it("copies only the fields a widget is drawn from: no command, folder, detail, error, card or picker", async () => {
    const { call, daemon } = setup();
    daemon.boards.set("B1", { pins: [pin("p1", "usage", {}, { status: "failed" }), pin("p2", "gone-one", {}, { ranAt: `${SECRET}not a time!` })], pinChoices: [`${SECRET}choice`] });
    const chat = resultOf<RemoteChat>(await call("chat.read", { botId: "B1" }));
    const read = resultOf<RemoteWidgets>(await call("widgets.read", { botId: "B1" }));
    expect(JSON.stringify([chat, read])).not.toContain("SECRET");
    expect(read.items).toEqual([
      { id: "p1", name: "usage", chip: { text: "3 open", tone: "warning" }, state: "failed", ranAt: "10:42", refreshable: true, template: expect.stringMatching(/^[\w-]{16}$/), data: expect.any(String) },
      { id: "p2", name: "gone-one", chip: { text: "3 open", tone: "warning" }, state: "ok", gone: true },
    ]);
  });

  it("gives nothing of a bot outside the device's scope, or of a pin that bot does not have", async () => {
    const { call, daemon } = setup({ bots: ["B1"], project: null });
    expect(code(await call("widgets.read", { botId: "B2" }))).toBe("not_found");
    expect(code(await call("widgets.refresh", { botId: "B2", id: "other" }))).toBe("not_found");
    expect(code(await call("widgets.part", { botId: "B2", id: "other", part: "data", hash: "a".repeat(16), offset: 0 }))).toBe("not_found");
    expect(code(await call("widgets.part", { botId: "B1", id: "other", part: "data", hash: "a".repeat(16), offset: 0 }))).toBe("not_found");
    expect(code(await call("widgets.refresh", { botId: "B1", id: "other" }))).toBe("not_found");
    // Never a component, path or command from the device.
    for (const extra of [{ command: "rm" }, { name: "usage" }, { folder: "/" }, { ids: ["p1"] }]) {
      expect(code(await call("widgets.refresh", { botId: "B1", id: "p1", ...extra }))).toBe("bad_request");
    }
    expect(daemon.pins).toEqual([]);
  });

  it("gives nothing to a device revoked while the chat was being read", async () => {
    for (const [op, args] of [["widgets.read", {}], ["widgets.part", { id: "p1", part: "data", hash: "a".repeat(16), offset: 0 }], ["widgets.refresh", { id: "p1" }]] as const) {
      const { call, daemon, devices, device } = setup();
      const held = gate();
      daemon.readGate = held.wait;
      const out = call(op, { botId: "B1", ...args });
      await until(() => daemon.gatedReads, { what: "the read at the gate" });
      devices.revoke(device.id);
      held.open();
      expect(code(await out), op).toBe("revoked");
      expect(daemon.pins).toEqual([]);
    }
  });

  it("answers revoked for a device revoked while the plugin ran", async () => {
    const { call, daemon, devices, device } = setup();
    const held = gate();
    daemon.pinGate = held.wait;
    const out = call("widgets.refresh", { botId: "B1", id: "p1" });
    await until(() => daemon.pins.length, { what: "the plugin to be running" });
    devices.revoke(device.id);
    held.open();
    expect(code(await out)).toBe("revoked");
  });

  it("gives contents in pieces that fit a frame, bound to their hash", async () => {
    const { call, daemon } = setup();
    const data = JSON.stringify({ blob: randomBytes(300_000).toString("base64") });
    daemon.boards.set("B1", { pins: [pin("p1", "usage", {}, { data })] });
    const [item] = resultOf<RemoteWidgets>(await call("widgets.read", { botId: "B1" })).items;
    const pieces: Buffer[] = [];
    let offset = 0, total = 1;
    while (offset < total) {
      const answer = await call("widgets.part", { botId: "B1", id: "p1", part: "data", hash: item!.data, offset });
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(MAX_D_BYTES);
      const piece = resultOf<RemoteWidgetPart>(answer);
      pieces.push(Buffer.from(piece.data, "base64"));
      offset += pieces.at(-1)!.length;
      total = piece.total;
    }
    expect(pieces.length).toBeGreaterThan(1);
    expect(gunzipSync(Buffer.concat(pieces)).toString()).toBe(data);
    expect(code(await call("widgets.part", { botId: "B1", id: "p1", part: "data", hash: item!.data, offset: total }))).toBe("bad_request");
    daemon.boards.set("B1", { pins: [pin("p1", "usage", {}, { data: `{"new":1}` })] });
    expect(code(await call("widgets.part", { botId: "B1", id: "p1", part: "data", hash: item!.data, offset: 0 }))).toBe("changed");
    daemon.templates.set("usage", "<p>new</p>");
    expect(code(await call("widgets.part", { botId: "B1", id: "p1", part: "template", hash: item!.template, offset: 0 }))).toBe("changed");
  });

  it("caps what is sent: too large a content is marked and never given, and at most twenty pins", async () => {
    const { call, daemon } = setup();
    // Bytes, not characters.
    const data = "字".repeat(MAX_WIDGET_BYTES / 3 + 1);
    daemon.boards.set("B1", { pins: [pin("p1", "usage", {}, { data }), ...Array.from({ length: 30 }, (_, i) => pin(`q${i}`, "disk"))] });
    const read = resultOf<RemoteWidgets>(await call("widgets.read", { botId: "B1" }));
    expect(read.items).toHaveLength(20);
    expect(read.cut).toBe(true);
    expect(read.items[0]).toMatchObject({ large: true });
    expect(read.items[0]!.data).toBeUndefined();
    expect(code(await call("widgets.part", { botId: "B1", id: "p1", part: "data", hash: "a".repeat(16), offset: 0 }))).toBe("too_large");
    // Past the list: not given, not run.
    expect(code(await call("widgets.part", { botId: "B1", id: "q25", part: "data", hash: "a".repeat(16), offset: 0 }))).toBe("not_found");
    expect(code(await call("widgets.refresh", { botId: "B1", id: "q25" }))).toBe("not_found");
    expect(daemon.pins).toEqual([]);
  });
});

describe("remote v1 widgets: refresh", () => {
  const state = (answer: CallResult) => resultOf<RemoteWidgetRefresh>(answer);

  it("asks only for a pin's ↻ with force, or for the shown ones by id; never a command, never pinsVisible", async () => {
    const { call, daemon } = setup();
    expect(state(await call("widgets.refresh", { botId: "B1" }))).toEqual({ state: "started", ids: ["p1"] });
    expect(state(await call("widgets.refresh", { botId: "B1", id: "p2" }))).toEqual({ state: "started", ids: ["p2"] });
    expect(daemon.pins).toEqual([
      { botId: "B1", action: { type: "pinShown", ids: ["p1"] } },
      { botId: "B1", action: { type: "pinCommand", id: "p2", force: true } },
    ]);
  });

  it("says nothing ran unless the plugin's count is a number above zero", async () => {
    for (const ran of ["1", 0, undefined]) {
      const { call, daemon } = setup();
      daemon.pinAnswer = () => ({ ok: true, result: { ran } });
      expect(state(await call("widgets.refresh", { botId: "B1" }))).toEqual({ state: "nothing", ids: [] });
    }
  });

  it("drops the plugin's approval request: the command does not leave", async () => {
    const { call, daemon } = setup();
    daemon.pinAnswer = () => ({ ok: true, result: { accepted: false, needsApproval: { command: `${SECRET}command`, folder: `${SECRET}folder`, detail: `${SECRET}detail`, card: "x" } } });
    const answer = await call("widgets.refresh", { botId: "B1", id: "p1" });
    expect(state(answer)).toEqual({ state: "needs_approval", ids: ["p1"] });
    expect(JSON.stringify(answer)).not.toContain("SECRET");
  });

  it("says nothing of a plugin's failure, and lets the pin be asked again", async () => {
    const { call, daemon } = setup();
    daemon.pinAnswer = () => ({ ok: false, code: "unavailable" });
    expect(code(await call("widgets.refresh", { botId: "B1", id: "p1" }))).toBe("unavailable");
    daemon.pinAnswer = () => ({ ok: true, result: { accepted: false, error: `${SECRET}error` } });
    const answer = await call("widgets.refresh", { botId: "B1", id: "p1" });
    expect(state(answer)).toEqual({ state: "not_run", ids: ["p1"] });
    expect(JSON.stringify(answer)).not.toContain("SECRET");
    // A throw carries no text either.
    daemon.pinAction = async () => { throw new Error(`${SECRET}thrown`); };
    const thrown = await call("widgets.refresh", { botId: "B1", id: "p2" });
    expect(code(thrown)).toBe("unavailable");
    expect(JSON.stringify(thrown)).not.toContain("SECRET");
  });

  it("keeps the 30 s for a refresh that may have run, not for one botlingd did not apply", async () => {
    const { call, daemon } = setup();
    daemon.pinAnswer = () => ({ ok: false, code: "unconfirmed" });
    expect(state(await call("widgets.refresh", { botId: "B1", id: "p1" }))).toEqual({ state: "unconfirmed", ids: ["p1"] });
    expect(code(await call("widgets.refresh", { botId: "B1", id: "p1" }))).toBe("too_soon");
    expect(daemon.pins).toHaveLength(1);
    daemon.pinAnswer = () => ({ ok: false, code: "refused" });
    expect(state(await call("widgets.refresh", { botId: "B1", id: "p2" }))).toEqual({ state: "not_run", ids: ["p2"] });
    expect(state(await call("widgets.refresh", { botId: "B1", id: "p2" }))).toEqual({ state: "not_run", ids: ["p2"] });
  });

  it("gives the component's size hints with its pin", async () => {
    const { call, daemon } = setup();
    daemon.sizes.set("usage", ["2x2", "4x2"]);
    const [first, second] = resultOf<RemoteWidgets>(await call("widgets.read", { botId: "B1" })).items;
    expect(first!.sizes).toEqual(["2x2", "4x2"]);
    expect(second!.sizes).toBeUndefined();
  });

  it("runs a pin at most once in 30 s", async () => {
    const { call, daemon, later } = setup();
    state(await call("widgets.refresh", { botId: "B1", id: "p1" }));
    expect(code(await call("widgets.refresh", { botId: "B1", id: "p1" }))).toBe("too_soon");
    expect(state(await call("widgets.refresh", { botId: "B1" }))).toEqual({ state: "nothing", ids: [] });
    later(29_999);
    expect(code(await call("widgets.refresh", { botId: "B1", id: "p1" }))).toBe("too_soon");
    later(1);
    state(await call("widgets.refresh", { botId: "B1", id: "p1" }));
    expect(daemon.pins).toHaveLength(2);
  });

  it("runs one refresh at a time per device", async () => {
    const { call, daemon } = setup();
    const held = gate();
    daemon.pinGate = held.wait;
    const first = call("widgets.refresh", { botId: "B1", id: "p1" });
    await until(() => daemon.pins.length, { what: "the first refresh to be running" });
    expect(code(await call("widgets.refresh", { botId: "B1", id: "p2" }))).toBe("busy");
    held.open();
    state(await first);
    state(await call("widgets.refresh", { botId: "B1", id: "p2" }));
  });

  it("sends nothing while botlingd is away, and runs nothing later", async () => {
    const { call, daemon } = setup();
    daemon.live = "offline";
    expect(code(await call("widgets.refresh", { botId: "B1", id: "p1" }))).toBe("unavailable");
    daemon.live = "live";
    expect(daemon.pins).toEqual([]);
    state(await call("widgets.refresh", { botId: "B1", id: "p1" }));
    expect(daemon.pins).toHaveLength(1);
  });

  it("never runs a pin with no command, or whose component is gone", async () => {
    const { call, daemon } = setup();
    daemon.boards.set("B1", { pins: [pin("p1", "usage", {}, { command: "" }), pin("p2", "gone-one")] });
    for (const id of ["p1", "p2"]) expect(code(await call("widgets.refresh", { botId: "B1", id }))).toBe("not_found");
    expect(state(await call("widgets.refresh", { botId: "B1" })).state).toBe("nothing");
    expect(daemon.pins).toEqual([]);
  });
});
