// Remote v1 visual replies (src/remote/graphic.ts, docs/remote-v1.md "Visual replies") over a scripted botlingd: a paired
// device sees a bot's three switches and changes one of them, only for a bot in its scope, only while still paired, only
// from the value it showed, never more than the Mac offers, and as one `bot.configure` with that one boolean.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BotSettingsView, BotView } from "../../src/contract";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import type { PrefsCommand } from "../../src/remote/prefs";
import type { RemoteBotList } from "../../src/remote/wire";
import { HostConnection } from "../../web-remote/src/client";
import { FakeDaemon, fakeBot, gate } from "../remote-fakes";

class GraphicDaemon extends FakeDaemon {
  /** What botlingd holds: the bot list and `bot.settings` both say it. */
  saved: Pick<BotView, "graphicMode" | "polishedMode" | "slidesMode" | "graphicModeBlocked"> = { graphicMode: false };
  writes: PrefsCommand[] = [];
  writeGate: Promise<void> | null = null;
  failure: { code: "internal" | "unconfirmed"; message: string } | null = null;
  override async bots() { return (await super.bots()).map((bot) => (bot.id === "B1" ? { ...bot, ...this.saved } : bot)); }
  async botSettings(botId: string): Promise<BotSettingsView> {
    const { graphicModeBlocked: _blocked, ...modes } = this.saved;
    return { botId, engines: ["claude"], primaryEffective: "claude", model: null, effort: null, subagentModel: null, codexModel: null, graphicMode: false, ...modes };
  }
  async engineModels() { return { status: "ready" as const, source: "t", message: "", models: [] }; }
  async write(command: PrefsCommand, allowed: () => boolean) {
    await this.writeGate;
    if (!allowed()) return { state: "failed" as const, error: { code: "revoked" as const, message: "" } };
    if (this.failure) return { state: "failed" as const, error: this.failure };
    this.writes.push(command);
    const { type: _type, botId: _bot, ...fields } = command as Extract<PrefsCommand, { type: "bot.configure" }>;
    this.saved = { ...this.saved, ...fields } as GraphicDaemon["saved"];
    return { state: "done" as const };
  }
}

function setup(scope: DeviceScope = { bots: "*", project: null }, hooks: { beforeDispatch?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "remote-graphic-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new GraphicDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta")];
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon, ...hooks });
  const call = (op: string, args: unknown) => gateway.call(device.id, op, args);
  return { devices, device, daemon, call };
}

const code = (answer: CallResult) => (answer.ok ? "ok" : answer.error.code);
const set = (field: string, value: unknown, was: unknown, over: Record<string, unknown> = {}) => ({ botId: "B1", field, value, was, ...over });

describe("remote v1 visual replies: gateway", () => {
  it("says each bot's mode in the list, and only those four things of it", async () => {
    const { call, daemon } = setup();
    const shown = async () => ((await call("bots.list", {})) as { result: RemoteBotList }).result.bots.find((bot) => bot.id === "B1")!.graphic;
    expect(await shown()).toEqual({ on: false });
    daemon.saved = { graphicMode: true, polishedMode: true, slidesMode: true, graphicModeBlocked: "unsupported" };
    expect(await shown()).toEqual({ on: true, blocked: "unsupported", polished: true, slides: true });
    daemon.saved = { graphicModeBlocked: "readOnly" };
    expect(await shown()).toEqual({ blocked: "readOnly" });
  });

  it("builds one bot.configure with that one boolean", async () => {
    const { call, daemon } = setup();
    for (const [field, value] of [["graphicMode", true], ["polishedMode", true], ["slidesMode", true], ["polishedMode", false], ["slidesMode", false], ["graphicMode", false]] as const) {
      expect(code(await call("bot.graphic", set(field, value, !value))), field).toBe("ok");
      expect(daemon.writes.at(-1)).toEqual({ type: "bot.configure", botId: "B1", [field]: value });
    }
    expect(daemon.writes).toHaveLength(6);
  });

  it("takes only the three fields, booleans, and nothing else of bot.configure", async () => {
    const { call, daemon } = setup();
    for (const args of [set("ticketMode", true, false), set("model", true, false), set("graphicMode", "true", false), set("graphicMode", true, null),
      set("graphicMode", 1, 0), set("graphicMode", true, false, { model: "opus" }), set("graphicMode", true, false, { engine: "claude" }), { botId: "B1", field: "graphicMode", value: true }]) {
      expect(code(await call("bot.graphic", args)), JSON.stringify(args)).toBe("bad_request");
    }
    expect(code(await call("bot.configure", { botId: "B1", graphicMode: true }))).toBe("bad_request");
    expect(daemon.writes).toEqual([]);
  });

  it("answers `changed` when the computer no longer holds what the page showed, and writes nothing for the value already there", async () => {
    const { call, daemon } = setup();
    daemon.saved = { graphicMode: true };
    expect(code(await call("bot.graphic", set("graphicMode", false, false)))).toBe("changed");
    expect(code(await call("bot.graphic", set("graphicMode", true, false)))).toBe("ok");
    expect(code(await call("bot.graphic", set("polishedMode", false, true)))).toBe("ok");
    expect(daemon.writes).toEqual([]);
  });

  it("offers no more than the Mac does: blocked, read-only, and refinements while the mode is off", async () => {
    const { call, daemon } = setup();
    expect(code(await call("bot.graphic", set("polishedMode", true, false)))).toBe("forbidden");
    expect(code(await call("bot.graphic", set("slidesMode", true, false)))).toBe("forbidden");
    daemon.saved = { graphicModeBlocked: "unsupported" };
    expect(code(await call("bot.graphic", set("graphicMode", true, false)))).toBe("forbidden");
    daemon.saved = {};
    expect(code(await call("bot.graphic", set("graphicMode", true, false)))).toBe("forbidden");
    daemon.saved = { graphicMode: true, graphicModeBlocked: "unsupported" };
    expect(code(await call("bot.graphic", set("polishedMode", true, false)))).toBe("forbidden");
    daemon.saved = { graphicMode: true, graphicModeBlocked: "readOnly" };
    expect(code(await call("bot.graphic", set("graphicMode", false, true)))).toBe("forbidden");
    expect(daemon.writes).toEqual([]);
    // Turning it off stays allowed where only turning it on is blocked.
    daemon.saved = { graphicMode: true, graphicModeBlocked: "unsupported" };
    expect(code(await call("bot.graphic", set("graphicMode", false, true)))).toBe("ok");
  });

  it("refuses a bot outside the scope and a revoked device", async () => {
    const out = setup({ bots: ["B2"], project: null });
    expect(code(await out.call("bot.graphic", set("graphicMode", true, false)))).toBe("not_found");
    const revoked = setup();
    revoked.devices.revoke(revoked.device.id);
    expect(code(await revoked.call("bot.graphic", set("graphicMode", true, false)))).toBe("revoked");
    expect([...out.daemon.writes, ...revoked.daemon.writes]).toEqual([]);
  });

  it("checks the device again after its reads, and again as the write goes out", async () => {
    // Revoked while it was asked: said so, also when nothing would be written.
    for (const was of [false, true]) {
      let revoke = () => {};
      const s = setup(undefined, { beforeDispatch: () => revoke() });
      revoke = () => s.devices.revoke(s.device.id);
      s.daemon.saved = { graphicMode: true };
      expect(code(await s.call("bot.graphic", set("graphicMode", true, was)))).toBe("revoked");
      expect(s.daemon.writes).toEqual([]);
    }
    // Revoked while the write waits for botlingd.
    const s = setup();
    const held = gate();
    let waiting = () => {};
    const reached = new Promise<void>((resolve) => { waiting = resolve; });
    const write = s.daemon.write.bind(s.daemon);
    s.daemon.write = async (command, allowed) => { waiting(); await held.wait; return write(command, allowed); };
    const asked = s.call("bot.graphic", set("graphicMode", true, false));
    await reached;
    s.devices.revoke(s.device.id);
    held.open();
    expect(code(await asked)).toBe("revoked");
    expect(s.daemon.writes).toEqual([]);
  });

  it("sends the device only botlingd's code, not its words", async () => {
    const { call, daemon } = setup();
    daemon.failure = { code: "internal", message: "/Users/someone/private" };
    const answer = await call("bot.graphic", set("graphicMode", true, false));
    expect(code(answer)).toBe("internal");
    expect(JSON.stringify(answer)).not.toContain("private");
  });

  it("is an action to the page's connection: not held, not sent later", async () => {
    const connection = new HostConnection({ hostId: "H1", hostName: "Mac", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 }, { url: "ws://relay.test/ws" } as never);
    expect(await connection.call("bot.graphic", set("graphicMode", true, false))).toMatchObject({ ok: false, error: { code: "offline" } });
  });
});
