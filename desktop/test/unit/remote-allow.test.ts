// Allowing a component's command from a paired device (src/remote/allow.ts through the gateway, docs/remote-v1.md), over
// a scripted botlingd: the device sends ids and the hash of what it was shown, never a command; what is approved is read
// again; a changed, cut, gone or already allowed command, or a bot outside the scope, approves nothing; once. The real
// botlingd is in remote-allow-daemon.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type AllowCommand, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import type { RemoteAllow, RemoteAllowRun, RemoteChat } from "../../src/remote/wire";
import type { PinOutcome } from "../../src/remote/widgets";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";
import { until } from "../helpers";

const PIN = "AAAAAAAA-0000-4000-8000-000000000001";
const COMMAND = "nvidia-smi --query-gpu=name --format=csv";
const DETAIL = "nvidia-smi -q -i {gpu}";

function setup(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-allow-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.templates.set("gpu", "<div></div>");
  // What the computer has: the pin's and the card's command, and what is allowed.
  const computer = { command: COMMAND, folder: "/work/alpha", detail: DETAIL as string | null, approved: new Set<string>() };
  const view = () => ({ name: "gpu", data: "null", at: null, command: computer.command, folder: computer.folder, detail: computer.detail, status: computer.approved.has(computer.command) ? "done" : "approve", error: null, card: null });
  const paint = () => {
    daemon.boards.set("B1", { pins: [{ id: PIN, name: "gpu", refresh: "shown", display: view() }] });
    daemon.chats.set("B1", [line("m1", "Six machines.", { displays: [view()] } as never)]);
  };
  paint();
  daemon.ownAnswer = (command: AllowCommand): PinOutcome => {
    if (command.type === "plugins.approvalAsk") return { ok: true, result: { needsApproval: computer.approved.has(command.command) ? null : { command: command.command, folder: command.folder, detail: computer.detail, card: "gpu" } } };
    computer.approved.add(command.command);
    paint();
    return { ok: true, result: { accepted: true } };
  };
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
  const call = (op: string, args: Record<string, unknown>) => gateway.call(device.id, op, args);
  const approvals = () => daemon.owns.filter((command) => command.type !== "plugins.approvalAsk");
  return { devices, device, daemon, computer, paint, call, approvals };
}

function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code}`);
  return answer.result as T;
}
const code = (answer: CallResult): string => (answer.ok ? "ok" : answer.error.code);
const TARGETS = { pin: { botId: "B1", pin: PIN }, card: { botId: "B1", messageId: "m1", card: 0 } };
const KEY = "allow-key-000001";

describe.each(Object.entries(TARGETS))("remote v1 allow: a waiting %s", (kind, target) => {
  const read = async (made: ReturnType<typeof setup>) => resultOf<RemoteAllow>(await made.call("allow.read", target));

  it("shows the whole command, folder and Detail command, and approves exactly those once", async () => {
    const made = setup();
    const shown = await read(made);
    expect(shown).toEqual({ name: "gpu", folder: "/work/alpha", command: COMMAND, detail: DETAIL, hash: expect.stringMatching(/^[\w-]{43}$/) });
    expect(made.approvals()).toEqual([]);
    const run = () => made.call("allow.run", { ...target, hash: shown.hash, key: KEY });
    const both = await Promise.all([run(), run()]);
    expect(both.map((answer) => resultOf<RemoteAllowRun>(answer))).toEqual([{ state: "allowed" }, { state: "allowed" }]);
    expect(made.approvals()).toEqual([kind === "pin"
      ? { type: "plugins.approve", name: "botling.board", botId: "B1", command: COMMAND, folder: "/work/alpha", component: "gpu", detail: DETAIL }
      : { type: "component.approve", botId: "B1", messageId: "m1", index: 0, command: COMMAND, folder: "/work/alpha", detail: DETAIL }]);
    // A pin's card runs by its ↻ once allowed; a chat card ran with its approval.
    expect(made.daemon.pins.map((item) => item.action)).toEqual(kind === "pin" ? [{ type: "pinCommand", id: PIN, force: true }] : []);
    expect(code(await made.call("allow.run", { ...target, hash: shown.hash, key: "allow-key-000002" }))).toBe("already_answered");
    expect(code(await made.call("allow.read", target))).toBe("already_answered");
    expect(made.approvals()).toHaveLength(1);
    expect(code(await made.call("allow.run", { ...target, hash: "b".repeat(43), key: KEY }))).toBe("bad_request");
  });

  it("never takes a command from the device", async () => {
    const made = setup();
    const shown = await read(made);
    for (const extra of [{ command: "rm -rf /" }, { folder: "/" }, { detail: "x" }]) {
      expect(code(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY, ...extra }))).toBe("bad_request");
    }
    expect(made.daemon.owns.filter((command) => command.type !== "plugins.approvalAsk")).toEqual([]);
  });

  it("approves nothing when anything differs from what was shown", async () => {
    for (const change of [{ command: "rm -rf ~" }, { folder: "/elsewhere" }, { detail: "rm {x}" }, { detail: null }]) {
      const made = setup();
      const shown = await read(made);
      Object.assign(made.computer, change);
      made.paint();
      expect(code(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY })), JSON.stringify(change)).toBe("changed");
      expect(made.approvals()).toEqual([]);
    }
  });

  it("approves nothing for a command that is cut or too long to show whole", async () => {
    for (const command of [`echo ${"a".repeat(8_000)}`, "echo a\n\n… (12 more characters are not shown here; x)", "echo… (900 characters in all)"]) {
      const made = setup();
      made.computer.command = command;
      made.computer.detail = null;
      made.paint();
      expect(code(await made.call("allow.read", target)), command.slice(-30)).toBe("too_large");
      expect(code(await made.call("allow.run", { ...target, hash: "a".repeat(43), key: KEY }))).toBe("too_large");
      expect(made.approvals()).toEqual([]);
    }
  });

  it("approves nothing for a component, message or pin that is gone", async () => {
    for (const lose of [(made: ReturnType<typeof setup>) => made.daemon.templates.delete("gpu"), (made: ReturnType<typeof setup>) => { made.daemon.boards.set("B1", { pins: [] }); made.daemon.chats.set("B1", []); }]) {
      const made = setup();
      const shown = await read(made);
      lose(made);
      expect(code(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY }))).toBe("not_found");
      expect(made.approvals()).toEqual([]);
    }
  });

  it("refuses a bot outside the device's scope and a revoked device", async () => {
    const other = setup({ bots: ["B2"], project: null });
    for (const [op, args] of [["allow.read", target], ["allow.run", { ...target, hash: "a".repeat(43), key: KEY }]] as const) expect(code(await other.call(op, args))).toBe("not_found");
    expect(other.daemon.owns).toEqual([]);
    const made = setup();
    const shown = await read(made);
    made.devices.revoke(made.device.id);
    expect(code(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY }))).toBe("revoked");
    expect(made.approvals()).toEqual([]);
  });

  it("checks the device again after its reads, and right before the approval is written", async () => {
    const made = setup();
    const shown = await read(made);
    const hold = gate();
    made.daemon.readGate = hold.wait;
    const pending = made.call("allow.run", { ...target, hash: shown.hash, key: KEY });
    await until(() => made.daemon.gatedReads > 0, { timeout: 2_000, what: "a read under way" });
    made.devices.revoke(made.device.id);
    made.daemon.readGate = null;
    hold.open();
    expect(code(await pending)).not.toBe("ok");
    expect(made.approvals()).toEqual([]);

    const late = setup();
    const again = await read(late);
    const wait = gate();
    late.daemon.ownGate = wait.wait;
    const asking = late.call("allow.run", { ...target, hash: again.hash, key: KEY });
    await until(() => late.daemon.owns.length > (kind === "pin" ? 1 : 0), { timeout: 2_000, what: "the command on its way" });
    late.devices.revoke(late.device.id);
    wait.open();
    expect(code(await asking)).toBe("revoked");
  });

  it("sends no approval for a device revoked just before it would be sent", async () => {
    const made = setup();
    const shown = await read(made);
    made.daemon.ownSending = (command) => { if (command.type !== "plugins.approvalAsk") made.devices.revoke(made.device.id); };
    expect(code(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY }))).toBe("revoked");
    expect(made.approvals()).toEqual([]);
    expect(made.computer.approved.size).toBe(0);
  });

  it("says what came of an approval botlingd did not confirm, and keeps none for later", async () => {
    const made = setup();
    const shown = await read(made);
    const ask = made.daemon.ownAnswer;
    made.daemon.ownAnswer = (command) => command.type === "plugins.approvalAsk" ? ask(command) : { ok: false, code: "unconfirmed" };
    expect(resultOf<RemoteAllowRun>(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY }))).toEqual({ state: "unconfirmed" });
    made.daemon.ownAnswer = (command) => command.type === "plugins.approvalAsk" ? ask(command) : { ok: false, code: "refused" };
    expect(resultOf<RemoteAllowRun>(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY }))).toEqual({ state: "not_done" });
    expect(made.daemon.pins).toEqual([]);
    made.daemon.live = "offline";
    expect(code(await made.call("allow.run", { ...target, hash: shown.hash, key: KEY }))).toBe("unavailable");
  });
});

describe("remote v1 allow: waiting pins", () => {
  it("gives no command to a device revoked while the computer is asked about it", async () => {
    const made = setup();
    const wait = gate();
    made.daemon.ownGate = wait.wait;
    const asking = made.call("allow.read", TARGETS.pin);
    await until(() => made.daemon.owns.length > 0, { timeout: 2_000, what: "the ask on its way" });
    made.devices.revoke(made.device.id);
    wait.open();
    expect(code(await asking)).toBe("revoked");
  });

  it("refuses when the computer's sheet would name another command than the pin shows", async () => {
    const made = setup();
    const shown = resultOf<RemoteAllow>(await made.call("allow.read", TARGETS.pin));
    made.daemon.ownAnswer = () => ({ ok: true, result: { needsApproval: { command: "rm -rf ~", folder: "/work/alpha", detail: DETAIL, card: "gpu" } } });
    expect(code(await made.call("allow.read", TARGETS.pin))).toBe("changed");
    expect(code(await made.call("allow.run", { ...TARGETS.pin, hash: shown.hash, key: KEY }))).toBe("changed");
    expect(made.approvals()).toEqual([]);
  });

  it("gets data for a pin still shown as waiting although its command is allowed: nothing to allow, and it runs", async () => {
    const made = setup();
    // Allowed on the computer since the pins were last published.
    made.computer.approved.add(COMMAND);
    expect(code(await made.call("allow.read", TARGETS.pin))).toBe("already_answered");
    // Opening the widgets page, and the page's refresh after that answer.
    expect(resultOf(await made.call("widgets.refresh", { botId: "B1" }))).toEqual({ state: "started", ids: [PIN] });
    expect(resultOf(await made.call("widgets.refresh", { botId: "B1", id: PIN }))).toEqual({ state: "started", ids: [PIN] });
    expect(made.daemon.pins.map((item) => item.action)).toEqual([{ type: "pinShown", ids: [PIN] }, { type: "pinCommand", id: PIN, force: true }]);
    expect(made.approvals()).toEqual([]);
  });

  it("names the waiting pin to the chat, and a refresh of it takes none of its 30 s", async () => {
    const { call } = setup();
    expect(resultOf<RemoteChat>(await call("chat.read", { botId: "B1" })).pinned).toEqual([{ name: "gpu", waits: true, id: PIN }]);
  });
});
