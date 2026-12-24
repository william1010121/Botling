// Remote v1 choosing the engine (docs/remote-v1.md "Choosing the engine") over a scripted botlingd: a paired device sees
// a two-engine bot's pick, changes it as the computer does (`heads.answerWith`), and sends a message to the engine it
// was written for, once, and never to another.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BotSettingsView, BotView } from "../../src/contract";
import { actionOf, actionPrint, commandOf } from "../../src/remote/action";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult, type DaemonChat } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import type { PrefsCommand } from "../../src/remote/prefs";
import type { RemoteChat } from "../../src/remote/wire";
import { FakeDaemon, fakeBot } from "../remote-fakes";

class EngineDaemon extends FakeDaemon {
  engines: BotView["heads"] = ["claude", "agy"];
  to: "claude" | "codex" | "agy" = "claude";
  writes: PrefsCommand[] = [];
  override async bots() { return (await super.bots()).map((bot) => (bot.id === "B1" ? { ...bot, heads: this.engines } : bot)); }
  override async chat(botId: string): Promise<DaemonChat> {
    const chat = await super.chat(botId);
    return this.engines.length > 1 ? { ...chat, heads: { engines: this.engines, answerWith: this.to } } : chat;
  }
  async botSettings(botId: string): Promise<BotSettingsView> {
    return { botId, engines: this.engines, primaryEffective: this.to, model: null, effort: null, subagentModel: null, codexModel: null, graphicMode: false };
  }
  async engineModels() { return { status: "ready" as const, source: "t", message: "", models: [] }; }
  async write(command: PrefsCommand, allowed: () => boolean) {
    if (!allowed()) return { state: "failed" as const, error: { code: "revoked" as const, message: "" } };
    this.writes.push(command);
    if (command.type === "heads.answerWith") this.to = command.to as EngineDaemon["to"];
    return { state: "done" as const };
  }
}

function setup(scope: DeviceScope = { bots: "*", project: null }, hooks: { beforeDispatch?: () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "remote-engine-"));
  const devices = new DeviceStore(dir);
  const device = devices.completePairing(sha256hex(devices.createOffer(scope).secret), "phone", "t".repeat(43))!;
  const daemon = new EngineDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta")];
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon, ...hooks });
  const call = (op: string, args: unknown) => gateway.call(device.id, op, args);
  return { devices, device, daemon, call };
}

const code = (answer: CallResult) => (answer.ok ? "ok" : answer.error.code);
const send = (key: string, to?: string) => ({ botId: "B1", text: "hi", key, ...(to ? { to } : {}) });

describe("remote v1 choosing the engine: gateway", () => {
  it("names the engines and the pick of a bot with two, and nothing for one", async () => {
    const { call, daemon } = setup();
    const answer = async () => (await call("chat.read", { botId: "B1" }) as { result: RemoteChat }).result.answer;
    expect(await answer()).toEqual({ engines: ["claude", "agy"], to: "claude" });
    daemon.engines = ["claude"];
    expect(await answer()).toBeUndefined();
  });

  it("changes the pick with the computer's own command, only from the value shown and to an engine on for the bot", async () => {
    const { call, daemon } = setup();
    expect(code(await call("bot.answer", { botId: "B1", engine: "codex", was: "claude" }))).toBe("engine_off");
    expect(code(await call("bot.answer", { botId: "B1", engine: "agy", was: "codex" }))).toBe("changed");
    expect(code(await call("bot.answer", { botId: "B1", engine: "claude", was: "agy" }))).toBe("ok");
    expect(daemon.writes).toEqual([]);
    expect(code(await call("bot.answer", { botId: "B1", engine: "agy", was: "claude" }))).toBe("ok");
    expect(daemon.writes).toEqual([{ type: "heads.answerWith", botId: "B1", to: "agy" }]);
    expect(code(await call("bot.answer", { botId: "B1", engine: "both", was: "agy" }))).toBe("bad_request");
  });

  it("refuses the change outside the scope, or once revoked while it was asked", async () => {
    const out = setup({ bots: ["B2"], project: null });
    expect(code(await out.call("bot.answer", { botId: "B1", engine: "agy", was: "claude" }))).toBe("not_found");
    let revoke = () => {};
    const gone = setup(undefined, { beforeDispatch: () => revoke() });
    revoke = () => gone.devices.revoke(gone.device.id);
    expect(code(await gone.call("bot.answer", { botId: "B1", engine: "agy", was: "claude" }))).toBe("revoked");
    expect([...out.daemon.writes, ...gone.daemon.writes]).toEqual([]);
  });

  it("asks again as the change goes out: a device revoked by then is not allowed", async () => {
    const { call, daemon, devices, device } = setup();
    const asked: boolean[] = [];
    daemon.write = async (_command, allowed) => {
      asked.push(allowed());
      devices.revoke(device.id);
      asked.push(allowed());
      return { state: "failed" as const, error: { code: "revoked" as const, message: "" } };
    };
    expect(code(await call("bot.answer", { botId: "B1", engine: "agy", was: "claude" }))).toBe("revoked");
    expect(asked).toEqual([true, false]);
  });

  it("sends a message to the engine asked for, and the same key never again", async () => {
    const { call, daemon } = setup();
    expect(code(await call("chat.send", send("k-000001", "agy")))).toBe("ok");
    expect(code(await call("chat.send", send("k-000001", "claude")))).toBe("ok");
    expect(code(await call("chat.send", send("k-000002")))).toBe("ok");
    expect(daemon.actions.map((action) => action.args)).toEqual([
      expect.objectContaining({ to: "agy" }), expect.not.objectContaining({ to: expect.anything() }),
    ]);
  });

  it("sends nothing when that engine is no longer on for the bot, and keeps that answer for the key", async () => {
    const { call, daemon } = setup();
    daemon.engines = ["claude"];
    expect(code(await call("chat.send", send("k-000003", "agy")))).toBe("engine_off");
    daemon.engines = ["claude", "agy"];
    expect(await call("chat.send", send("k-000003", "agy"))).toMatchObject({ ok: true, result: { state: "failed", error: { code: "engine_off" } } });
    expect(daemon.actions).toEqual([]);
    expect(code(await call("chat.send", send("k-000004", "both")))).toBe("bad_request");
  });

  it("keeps the engine through the outbox command, and prints a message without one as before", () => {
    const action = { op: "chat.send" as const, botId: "B1", text: "hi", to: "agy" as const };
    expect(commandOf(action)).toEqual({ type: "chat.send", botId: "B1", text: "hi", to: "agy" });
    expect(actionOf(commandOf(action))).toEqual(action);
    const bare = { op: "chat.send" as const, botId: "B1", text: "hi" };
    expect(actionPrint(action)).not.toBe(actionPrint(bare));
    expect(actionPrint(action)).not.toBe(actionPrint({ ...action, to: "claude" }));
    // The print an older agent journaled for the same words.
    expect(actionPrint(bare)).toBe("TVRBoy2AzvTV9WZHVsn6DQVVuHiOsyvwZzB6jUtPrgo");
  });
});
