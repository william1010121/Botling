// Pinned widgets on a real botlingd (out/server/main.cjs, fake engine, temp data folder) with the real botling.board: the
// host agent's daemon link and gateway, and a second front end standing for the computer (it pins a component and
// allows its command). Checked: the pin's contents reach a device without its command or folder; a refresh of a command
// not yet allowed runs nothing; once allowed it runs through `plugins.call`, and the agent hears the chat's change.
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import type { Command } from "../../src/contract";
import { FeLink, MemoryFeStorage, systemClock } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import type { Target } from "../../src/protocol";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, initHost, sha256hex } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import type { RemoteChat, RemoteWidgetPart, RemoteWidgetRefresh, RemoteWidgets } from "../../src/remote/wire";
import { BotlingdProcess, mainBotOf, testRoot } from "../botlingd-harness";
import { writeLibrary } from "../fixtures/components";
import { until } from "../helpers";

const root = testRoot("remote-widgets");
const closers: Array<() => unknown> = [];
afterAll(async () => { for (const close of closers.reverse()) await close(); });

const PIN = "AAAAAAAA-0000-4000-8000-000000000002";
function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code}`);
  return answer.result as T;
}

describe("remote v1 widgets on a real botlingd", () => {
  it("reads a pin, runs it only once the computer allowed its command, and hears the change", async () => {
    const data = join(root, "data");
    writeLibrary(data, ["gitlog"]);
    const daemon = new BotlingdProcess(data);
    closers.push(() => daemon.stop("SIGKILL"));
    await daemon.ready();
    const MAIN = mainBotOf(data);

    const computer = await FeLink.open({ storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.socket }), get token() { return daemon.token; }, deviceId: "script-window", feVersion: "3.0.0", clock: systemClock });
    closers.push(() => computer.close());
    computer.start();
    // By target and number: each target counts its own slots.
    const outcomes = new Map<string, unknown>();
    computer.on((event) => { if (event.type === "outcome") outcomes.set(`${event.item.slot.target}/${event.item.slot.n}`, event.item.outcome); });
    await until(() => computer.status.attached && computer.server, { timeout: 30_000, what: "the computer attached" });
    // A card's approval goes on its bot's stream, as the window sends it; the rest on the server's.
    const onComputer = async (cmd: Command, target = `srv:${computer.server}`): Promise<unknown> => {
      const item = await computer.submit(target as Target, cmd);
      const outcome = await until(() => (item.outcome ?? outcomes.get(`${item.slot.target}/${item.slot.n}`)) as { kind: string; result?: unknown } | undefined, { timeout: 30_000, what: cmd.type });
      expect(outcome.kind, JSON.stringify(outcome)).toBe("applied");
      await computer.dismiss(item.slot);
      return outcome.result;
    };
    const act = async (action: Record<string, unknown>) => ((await onComputer({ type: "plugins.call", name: "botling.board", method: "action", params: { botId: MAIN, action }, from: "chat" } as Command)) as { result: unknown }).result;

    const port = await DaemonLink.open({ storage: new MemoryFeStorage(), dial: unixDial({ path: daemon.socket }), token: () => daemon.token, outcomeWaitMs: 30_000 });
    closers.push(() => port.close());
    const stateDir = join(root, "remote");
    initHost(stateDir, { hostName: "test-mac", relay: "ws://127.0.0.1:1/ws" });
    const devices = new DeviceStore(stateDir);
    const device = devices.completePairing(sha256hex(devices.createOffer({ bots: "*", project: null }).secret), "phone", "t".repeat(43))!;
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(stateDir), daemon: port });
    const notices: Array<string[] | null> = [];
    gateway.onChange((_rev, bots) => notices.push(bots));
    port.start();
    await until(() => port.state() === "live", { timeout: 30_000, what: "daemon link live" });
    const call = (op: string, args: Record<string, unknown>) => gateway.call(device.id, op, args);

    expect(await until(async () => act({ type: "pin", id: PIN, name: "gitlog", refresh: "manual", minutes: 15 }).then((result) => (result as { pinned: boolean }).pinned ? result : null), { timeout: 30_000, every: 500, what: "the pin" })).toEqual({ pinned: true });
    // The library as the bot list last read it.
    await call("bots.list", {});
    await until(async () => resultOf<RemoteChat>(await call("chat.read", { botId: MAIN })).widgets, { timeout: 30_000, every: 300, what: "the widgets button" });
    const list = async () => resultOf<RemoteWidgets>(await call("widgets.read", { botId: MAIN }));
    const before = (await list()).items[0]!;
    expect(before).toMatchObject({ id: PIN, name: "gitlog", state: "approve", refreshable: true });
    const template = resultOf<RemoteWidgetPart>(await call("widgets.part", { botId: MAIN, id: PIN, part: "template", hash: before.template!, offset: 0 }));
    expect(gunzipSync(Buffer.from(template.data, "base64")).toString()).toContain("Commits:");

    const refused = await call("widgets.refresh", { botId: MAIN, id: PIN });
    expect(resultOf<RemoteWidgetRefresh>(refused)).toEqual({ state: "needs_approval", ids: [PIN] });
    expect(JSON.stringify([refused, await list()])).not.toContain("printf");

    const ask = (await onComputer({ type: "plugins.approvalAsk", name: "botling.board", botId: MAIN, command: `printf '{"n":3}'`, folder: await folderOf(), card: `pin/${PIN}`, component: "gitlog" } as Command, `bot:${MAIN}`)) as { needsApproval: { command: string; folder: string; detail?: string } };
    expect(await onComputer({ type: "plugins.approve", name: "botling.board", botId: MAIN, command: ask.needsApproval.command, folder: ask.needsApproval.folder, component: "gitlog", detail: ask.needsApproval.detail } as Command, `bot:${MAIN}`)).toEqual({ accepted: true });

    async function folderOf(): Promise<string> {
      const chat = (await port.chat(MAIN)).board as { pins: Array<{ display: { folder: string } }> };
      return chat.pins[0]!.display.folder;
    }

    // Past the 30 s gap of the first attempt: a new gateway, as after an agent restart.
    const again = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(stateDir), daemon: port });
    const from = notices.length;
    expect(resultOf<RemoteWidgetRefresh>(await again.call(device.id, "widgets.refresh", { botId: MAIN, id: PIN }))).toEqual({ state: "started", ids: [PIN] });
    await until(() => notices.slice(from).some((bots) => bots?.includes(MAIN)), { timeout: 30_000, what: "a change notice for the run" });
    const after = await until(async () => { const item = (await list()).items[0]!; return item.state === "ok" && item.data !== before.data ? item : null; }, { timeout: 30_000, every: 300, what: "the new data" });
    const piece = resultOf<RemoteWidgetPart>(await call("widgets.part", { botId: MAIN, id: PIN, part: "data", hash: after.data!, offset: 0 }));
    expect(gunzipSync(Buffer.from(piece.data, "base64")).toString()).toBe(`{"n":3}`);

    // What the link itself holds to, as the command is written. Nothing here runs a command (the pin is not "shown").
    const press = (lifeMs: number, allowed: () => boolean = () => true) => port.pinAction(MAIN, { type: "pinShown", ids: [PIN] }, { lifeMs, allowed });
    // Revoked between the call and the write: never written, and the queue goes on.
    let asked = 0;
    expect(await press(5_000, () => ++asked === 1)).toEqual({ ok: false, code: "revoked" });
    expect(asked).toBeGreaterThan(1);
    expect(await press(5_000)).toEqual({ ok: true, result: { ran: 0 } });
    // Too late to write it: not sent.
    expect(await press(0)).toEqual({ ok: false, code: "unavailable" });
    expect(await press(5_000)).toEqual({ ok: true, result: { ran: 0 } });
    // Written, and botlingd does not answer: it may run.
    daemon.child.kill("SIGSTOP");
    try {
      expect(await press(300)).toEqual({ ok: false, code: "unconfirmed" });
    } finally {
      daemon.child.kill("SIGCONT");
    }
  }, 120_000);
});
