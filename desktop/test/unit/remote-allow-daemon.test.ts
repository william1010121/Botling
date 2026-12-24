// Allowing from the phone on a real botlingd (out/server/main.cjs, fake engine, temp data folder) with the real
// botling.board: a waiting pin and a waiting card are read and allowed by a paired device, run, and show their data; the
// computer's approved-commands.json holds them. A changed or cut command, a device without the bot and a second answer
// allow nothing.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryFeStorage } from "../../src/fe-link";
import { unixDial } from "../../src/fe-link/unix-dial";
import { DaemonLink } from "../../src/remote/daemon-port";
import { DeviceStore, initHost, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import type { RemoteAllow, RemoteAllowRun, RemoteCard, RemoteCardPin, RemoteChat, RemoteWidgetPart, RemoteWidgets } from "../../src/remote/wire";
import { BotlingdProcess, mainBotOf, testRoot } from "../botlingd-harness";
import { writeLibrary } from "../fixtures/components";
import { until } from "../helpers";

const root = testRoot("remote-allow");
const closers: Array<() => unknown> = [];
afterAll(async () => { for (const close of closers.reverse()) await close(); });

function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code} ${answer.error.message}`);
  return answer.result as T;
}
const code = (answer: CallResult): string => (answer.ok ? "ok" : answer.error.code);

function approvedFile(data: string): string {
  const found = (readdirSync(data, { recursive: true }) as string[]).find((name) => name.endsWith("approved-commands.json"));
  return found && existsSync(join(data, found)) ? readFileSync(join(data, found), "utf8") : "";
}

describe("remote v1 allow on a real botlingd", () => {
  it("allows a waiting pin and card from the phone, which then show data; refuses what differs", async () => {
    const data = join(root, "data");
    writeLibrary(data, ["status", "gitlog"]);
    // A component whose Detail command is too long to show whole.
    const wide = join(data, "plugins", "ccb-components", "components", "wide");
    mkdirSync(wide, { recursive: true });
    writeFileSync(join(wide, "template.html"), "<div></div>");
    writeFileSync(join(wide, "about.md"), `A wide one.\nCommand: printf '{}'\nDetail command: printf ${"a".repeat(9_000)}`);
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
    let sent = 0;
    const say = async (text: string) => {
      const before = new Set((await chat()).lines.map((item) => item.id));
      expect(await call("chat.send", { botId: MAIN, text: `/say ${text}`, key: `allow-send-${String(++sent).padStart(4, "0")}` })).toMatchObject({ ok: true });
      return until(async () => (await chat()).lines.find((item) => item.role === "bot" && !before.has(item.id) && item.cards?.length && item.state === "done"), { timeout: 30_000, every: 300, what: "the reply with its card" });
    };
    await call("bots.list", {});

    // A pin of a command not allowed yet.
    const run = await say(`Run: <show name="gitlog"></show>`);
    const runAt = { botId: MAIN, messageId: run.id, card: 0 };
    expect(resultOf<RemoteCardPin>(await call("card.pin", { ...runAt, on: true, key: "allow-pin-0001" }))).toEqual({ state: "pinned" });
    const pinned = (await until(async () => (await chat()).pinned?.[0]?.id ? (await chat()).pinned : null, { timeout: 30_000, every: 300, what: "the waiting pin" }))!;
    const pin = { botId: MAIN, pin: pinned[0]!.id! };
    const shown = resultOf<RemoteAllow>(await call("allow.read", pin));
    expect(shown).toMatchObject({ name: "gitlog", command: `printf '{"n":3}'`, detail: "printf 'detail-%s' {hash}" });
    expect(shown.folder.length).toBeGreaterThan(1);
    expect(approvedFile(data)).not.toContain("printf");

    // Not this device's bot; a hash of something else; the Detail command changed since it was shown.
    for (const [op, args] of [["allow.read", pin], ["allow.run", { ...pin, hash: shown.hash, key: "allow-run-other" }]] as const) {
      expect(await gateway.call(other.id, op, args), op).toMatchObject({ ok: false, error: { code: "not_found" } });
    }
    expect(code(await call("allow.run", { ...pin, hash: "a".repeat(43), key: "allow-run-0000" }))).toBe("changed");
    const about = join(data, "plugins", "ccb-components", "components", "gitlog", "about.md");
    const was = readFileSync(about, "utf8");
    writeFileSync(about, was.replace("detail-%s", "other-%s"));
    expect(code(await call("allow.run", { ...pin, hash: shown.hash, key: "allow-run-0001" }))).toBe("changed");
    expect(approvedFile(data)).not.toContain("printf");
    writeFileSync(about, was);
    const again = resultOf<RemoteAllow>(await call("allow.read", pin));

    // Allowed: it runs without another tap, and the data is there.
    expect(resultOf<RemoteAllowRun>(await call("allow.run", { ...pin, hash: again.hash, key: "allow-run-0002" }))).toEqual({ state: "allowed" });
    expect(approvedFile(data)).toContain("printf");
    const widget = await until(async () => {
      const item = resultOf<RemoteWidgets>(await call("widgets.read", { botId: MAIN })).items[0]!;
      if (item.state !== "ok" || !item.data) return null;
      const part = resultOf<RemoteWidgetPart>(await call("widgets.part", { botId: MAIN, id: item.id, part: "data", hash: item.data, offset: 0 }));
      return gunzipSync(Buffer.from(part.data, "base64")).toString() === `{"n":3}` ? item : null;
    }, { timeout: 30_000, every: 300, what: "the pin's data" });
    expect(widget.chip?.text).not.toBe("Allow?");
    expect(code(await call("allow.run", { ...pin, hash: again.hash, key: "allow-run-0003" }))).toBe("already_answered");

    // A card in the chat that is not pinned, with a command of its own.
    const own = await say(`Now: <show name="status" command="printf '{&quot;ok&quot;:true}'"></show>`);
    const ownAt = { botId: MAIN, messageId: own.id, card: 0 };
    expect(resultOf<RemoteCard>(await call("card.read", ownAt))).toMatchObject({ state: "approve" });
    const card = resultOf<RemoteAllow>(await call("allow.read", ownAt));
    expect(card).toMatchObject({ name: "status", detail: null, folder: shown.folder });
    expect(code(await gateway.call(other.id, "allow.run", { ...ownAt, hash: card.hash, key: "allow-run-other2" }))).toBe("not_found");
    const answers = await Promise.all([1, 2].map(() => call("allow.run", { ...ownAt, hash: card.hash, key: "allow-run-0004" })));
    expect(answers.map((answer) => resultOf<RemoteAllowRun>(answer).state)).toEqual(["allowed", "allowed"]);
    await until(async () => { const read = resultOf<RemoteCard>(await call("card.read", ownAt)); return read.state === "ok" && read.data ? read : null; }, { timeout: 30_000, every: 300, what: "the card's data" });
    expect(code(await call("allow.run", { ...ownAt, hash: card.hash, key: "allow-run-0005" }))).toBe("already_answered");

    // A command too long to show whole is never allowed from here.
    const long = await say(`Long: <show name="wide"></show>`);
    expect(code(await call("allow.read", { botId: MAIN, messageId: long.id, card: 0 }))).toBe("too_large");
    expect(code(await call("allow.run", { botId: MAIN, messageId: long.id, card: 0, hash: "a".repeat(43), key: "allow-run-0006" }))).toBe("too_large");
    expect(approvedFile(data)).not.toContain("aaaaaaaaaa");

    // What the link holds to: revoked between the call and the write, an approval is never written.
    const last = await say(`Last: <show name="status" command="printf late-one"></show>`);
    let asked = 0;
    const late = await port.ownCommand({ type: "component.approve", botId: MAIN, messageId: last.id, index: 0, command: "printf late-one", folder: shown.folder }, { lifeMs: 5_000, allowed: () => ++asked === 1 });
    expect(late).toEqual({ ok: false, code: "revoked" });
    expect(asked).toBeGreaterThan(1);
    expect(approvedFile(data)).not.toContain("late-one");
  }, 240_000);
});
