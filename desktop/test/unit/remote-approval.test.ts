// Remote v1's tool approvals (src/remote/approval.ts, gateway.ts, docs/remote-v1.md) over a scripted botlingd: a card
// gets a view only when it is whole; `approval.answer` takes effect only for the card the page was shown, open, its
// button's action as said, once; `chat.choose` / `chat.answer` and every other approval-like card stay refused.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChoiceView, MessageView } from "../../src/contract";
import { permissionText } from "../../src/core/bot/view-functions";
import { permissionSummary } from "../../src/core/agent/stream";
import { APPROVAL_MAX_CHARS, approvalCard } from "../../src/remote/approval";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { APPROVAL_LIFE_MS, RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { MAX_D_BYTES, type ActionReceipt, type RemoteBot, type RemoteChat, type RemoteLine } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, line } from "../remote-fakes";

const choice = (label: string, action: ChoiceView["action"], detail: string | null = null): ChoiceView => ({ label, detail, recommended: action === "allowOnce", action });
const BUTTONS = [choice("Allow once", "allowOnce"), choice("Always allow this command", "alwaysAllow", "For alpha, from now on"), choice("Don't allow", "deny")];
const card = (id: string, text = permissionText("Bash", "rm -rf build"), over: Partial<MessageView> = {}): MessageView =>
  line(id, text, { choices: BUTTONS, chosen: null, approval: { tool: "Bash", expires: "2099-01-01T00:00:00.000Z" }, ...over });

function setup(scope: DeviceScope = { bots: "*", project: null }, lines: MessageView[] = [card("a1")]) {
  const dir = mkdtempSync(join(tmpdir(), "remote-ap-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha", { approvals: 1 }), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.chats.set("B1", lines);
  const journal = new Journal(dir);
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal, daemon });
  return { dir, devices, device, daemon, journal, gateway };
}

function ok<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  return (answer as { result: T }).result;
}
const read = async (s: ReturnType<typeof setup>, limit?: number) => ok<RemoteChat>(await s.gateway.call(s.device.id, "chat.read", { botId: "B1", ...(limit ? { limit } : {}) }));
const shown = async (s: ReturnType<typeof setup>, id = "a1"): Promise<RemoteLine> => (await read(s)).lines.find((item) => item.id === id)!;
const answerArgs = (view: RemoteLine, index: number, key: string) =>
  ({ botId: "B1", messageId: view.id, index, action: view.approval!.buttons[index]!.action, hash: view.approval!.hash, key });
const refused = (code: string) => ({ ok: false, error: { code } });

describe("remote v1: what a tool approval card shows", () => {
  it("reads who asks, the tool, the whole command, the reason and the buttons of each shape the app writes", () => {
    const command = "echo a\n~~~\n~~~~ `b`\n\necho c";
    expect(approvalCard(card("a", permissionText("Bash", command)))).toMatchObject({ tool: "Bash", command, asker: null, blocked: false, note: "" });
    const worker = permissionText("Bash", "ls").replace(/^Wants to use/, "Worker “build it”: auto mode blocked") + "\n\nReason: outside the folder";
    expect(approvalCard(card("b", worker))).toMatchObject({ asker: { kind: "worker", name: "build it" }, blocked: true, command: "ls", note: "Reason: outside the folder" });
    expect(approvalCard(card("c", permissionText("Read", "/a b").replace(/^Wants to use/, "Subagent “x”: auto mode blocked")))).toMatchObject({ asker: { kind: "subagent", name: "x" } });
    expect(approvalCard(card("d"))!.buttons.map((b) => b.action)).toEqual(["allowOnce", "alwaysAllow", "deny"]);
    // The hash covers the words and the buttons.
    const hash = approvalCard(card("d"))!.hash;
    expect(approvalCard(card("d", permissionText("Bash", "rm -rf builD")))!.hash).not.toBe(hash);
    expect(approvalCard(card("d", undefined, { choices: [choice("Allow once", "allowOnce"), choice("Always allow this command", "alwaysAllow", "For beta, from now on"), choice("Don't allow", "deny")] })))!.not.toMatchObject({ hash });
  });

  it("has no view for a card anything was cut from, of another shape, or with a button that says nothing", () => {
    const long = permissionSummary("Bash", { command: "x".repeat(2_500) });
    expect(long).toMatch(/characters in all/);
    expect(approvalCard(card("a", permissionText("Bash", long)))).toBeNull();
    expect(approvalCard(card("a", permissionText("Bash", "ls -la …")))).toBeNull();
    expect(approvalCard(card("a", permissionText("mcp__x__y", permissionSummary("mcp__x__y", { text: "y".repeat(900) }))))).toBeNull();
    expect(approvalCard(card("a", permissionText("Bash", "x".repeat(APPROVAL_MAX_CHARS))))).toBeNull();
    expect(approvalCard(card("a", "Wants to use `Bash`:\n\n~~~\necho never closed"))).toBeNull();
    expect(approvalCard(card("a", "Install this plugin?"))).toBeNull();
    expect(approvalCard(card("a", undefined, { choices: [choice("Allow", null), choice("Deny", "deny")] }))).toBeNull();
    expect(approvalCard(line("a", permissionText("Bash", "ls"), { choices: BUTTONS }))).toBeNull(); // not an approval
  });

  it("has no view for a card that does not hold all that would run", () => {
    const view = (tool: string, summary: string, blocked = false) => approvalCard(card("a", blocked
      ? permissionText(tool, summary).replace(/^Wants to use/, "Auto mode blocked") : permissionText(tool, summary)));
    // The file's name without what would be written; one field of a tool's input; JSON with its nested values left out.
    for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit", "Permissions"]) expect(view(tool, "/a/b.ts")).toBeNull();
    expect(view("mcp__x__remove", permissionSummary("mcp__x__remove", { path: "/a", recursive: true }))).toBeNull();
    expect(view("mcp__x__send", permissionSummary("mcp__x__send", { items: [{ id: 1 }] }))).toBeNull();
    expect(view("Monitor", permissionSummary("Monitor", { ws: { url: "wss://x" } }, "watch the build"))).toBeNull();
    // A blocked call nothing is known of, and one codex's reviewer names only by its kind.
    expect(view("Read", "Read", true)).toBeNull();
    expect(view("Bash", "")).toBeNull();
    for (const kind of ["a call", "networkAccess", "mcpToolCall", "writeStdin", "requestPermissions"]) expect(view("Bash", kind, true)).toBeNull();
    expect(view("Bash", "command")).not.toBeNull(); // asked, not reviewed: the command itself
    // A moved worker's words follow the summary (core/server/agents.ts): a cut one is still cut.
    const moved = ' (worker "w" on alpha)';
    expect(view("Bash", permissionSummary("Bash", { command: "x".repeat(2_500) }) + moved)).toBeNull();
    expect(view("Bash", "rm -rf a…" + moved)).toBeNull();
    expect(view("Bash", "rm -rf a" + moved)).not.toBeNull();
    // Antigravity's card is its title and the whole input.
    expect(view("execute", 'run_command\n{"CommandLine":"ls","nested":{"a":1}}')).not.toBeNull();
    for (const summary of ["run_command\n", "run_command\n{}", "run_command\nls", "run_command"]) expect(view("execute", summary)).toBeNull();
    for (const tool of ["Read", "WebFetch", "Monitored command"]) expect(view(tool, "https://example.com/x")).not.toBeNull();
  });

  it("gives a newer page the card and an older one the computer; a cut card says so and has no buttons", async () => {
    const s = setup(undefined, [card("a1"), card("a2", permissionText("Bash", "x".repeat(APPROVAL_MAX_CHARS)))]);
    expect(await shown(s)).toMatchObject({ elsewhere: true, answerable: true, approval: { command: "rm -rf build" } });
    const cut = await shown(s, "a2");
    expect(cut).toMatchObject({ elsewhere: true, approvalCut: true });
    expect(cut.approval).toBeUndefined();
    expect(cut.choices).toBeUndefined();
  });

  it("says on the bot list what waits, for the cards a device can answer", async () => {
    const s = setup();
    const { bots } = ok<{ bots: RemoteBot[] }>(await s.gateway.call(s.device.id, "bots.list", {}));
    expect(bots.find((b) => b.id === "B1")).toMatchObject({ approvals: 1, ask: { here: 1, messageId: "a1", tool: "Bash", text: "rm -rf build" } });
    expect(bots.find((b) => b.id === "B2")!.ask).toBeUndefined();
  });

  it("keeps a waiting card among the lines read, and within one frame at the largest", async () => {
    // Control characters take six bytes each on the wire, and a card goes twice in its line.
    const big = (id: string) => card(id, permissionText("Bash", "\u0001".repeat(APPROVAL_MAX_CHARS - 100)));
    const filler = Array.from({ length: 60 }, (_, i) => line(`l${i}`, "x".repeat(8_000)));
    const s = setup(undefined, [card("old"), ...filler, big("new")]);
    const chat = await read(s, 30);
    expect(Buffer.byteLength(JSON.stringify(chat))).toBeLessThanOrEqual(MAX_D_BYTES);
    expect(chat.lines.find((l) => l.id === "old")!.approval).toBeTruthy();
    expect(chat.lines.at(-1)).toMatchObject({ id: "new", answerable: true });
  });
});

describe("remote v1: a blocked call's card on the bot list (it never expires; the app does not count it)", () => {
  const NOW = Date.parse("2026-12-23T12:00:00.000Z");
  const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
  const blocked = (id: string, over: Partial<MessageView> = {}) =>
    card(id, permissionText("Bash", "rm -rf build"), { time: at(5), approval: { tool: "Bash", expires: null }, ...over });
  const day = 24 * 60;
  function list(lines: MessageView[], over: Parameters<typeof fakeBot>[2] = {}) {
    const s = setup(undefined, lines);
    s.daemon.bots_ = [fakeBot("B1", "alpha", { lastActivity: at(5), ...over })];
    const clock = { now: NOW };
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices: s.devices, journal: s.journal, daemon: s.daemon, now: () => clock.now });
    const read = async () => ok<{ bots: RemoteBot[] }>(await gateway.call(s.device.id, "bots.list", {})).bots[0]!;
    return { ...s, gateway, clock, read };
  }

  it("counts it and says what it wants to run, and drops it on the next list once answered on the computer", async () => {
    const s = list([blocked("d1")]);
    expect(await s.read()).toMatchObject({ approvals: 1, ask: { here: 1, messageId: "d1", tool: "Bash", text: "rm -rf build" } });
    expect(await shown(s, "d1")).toMatchObject({ lasts: true, answerable: true });
    // Answered there: the chat has nothing newer, and it is read again all the same.
    s.daemon.chats.set("B1", [blocked("d1", { chosen: 0 })]);
    const after = await s.read();
    expect(after.approvals).toBe(0);
    expect(after.ask).toBeUndefined();
  });

  it("counts nothing for one the user wrote after, one older than 7 days, or one a restart closed", async () => {
    for (const lines of [
      [blocked("d1"), line("u1", "leave it", { role: "user", time: at(1) })],
      [blocked("d1", { time: at(8 * day) }), line("r1", "done", { time: at(5) })],
      [blocked("d1", { answer: "No longer needed" })],
    ]) {
      const bot = await list(lines).read();
      expect(bot.approvals).toBe(0);
      expect(bot.ask).toBeUndefined();
    }
  });

  it("counts each card once when the bot also has one the app counts, and a too long one without a row line", async () => {
    const live = card("a1", permissionText("Bash", "ls"), { time: at(5) });
    expect(await list([live, blocked("d1")], { approvals: 1 }).read()).toMatchObject({ approvals: 2, ask: { here: 2, messageId: "a1" } });
    const long = await list([blocked("d1", { text: permissionText("Bash", "x".repeat(APPROVAL_MAX_CHARS)) })]).read();
    expect(long.approvals).toBe(1);
    expect(long.ask).toBeUndefined();
  });

  it("reads a chat again only for newer activity, a working bot's not within 10 s, and none quiet for 7 days", async () => {
    const s = list([line("r1", "working", { time: at(5) })], { working: true });
    await s.read();
    await s.read();
    expect(s.daemon.cardReads).toEqual(["B1"]);
    s.daemon.chats.set("B1", [blocked("d1")]);
    s.daemon.bots_ = [fakeBot("B1", "alpha", { working: true, lastActivity: at(4) })];
    expect((await s.read()).approvals).toBe(0);
    s.clock.now += 10_000;
    expect((await s.read()).approvals).toBe(1);
    expect(s.daemon.cardReads).toEqual(["B1", "B1"]);
    const quiet = list([blocked("d1", { time: at(9 * day) })], { lastActivity: at(9 * day) });
    expect((await quiet.read()).approvals).toBe(0);
    expect(quiet.daemon.cardReads).toEqual([]);
  });

  it("reads at most twelve such chats a list, the rest on later ones", async () => {
    const s = list([blocked("d1")]);
    s.daemon.bots_ = Array.from({ length: 15 }, (_, i) => fakeBot(`B${i}`, `bot${i}`, { lastActivity: at(5) }));
    await s.read();
    expect(s.daemon.cardReads).toHaveLength(12);
    await s.read();
    expect(new Set(s.daemon.cardReads).size).toBe(15);
  });
});

describe("remote v1: approval.answer", () => {
  it("sends each button's own pick to Core once, with a short life and the device check", async () => {
    for (const [index, action] of [[0, "allowOnce"], [1, "alwaysAllow"], [2, "deny"]] as const) {
      const s = setup();
      const args = answerArgs(await shown(s), index, `key-answer-${index}`);
      expect(args.action).toBe(action);
      const [first, second] = await Promise.all([s.gateway.call(s.device.id, "approval.answer", args), s.gateway.call(s.device.id, "approval.answer", args)]);
      expect(ok<ActionReceipt>(first).state).toBe("done");
      expect(ok<ActionReceipt>(second).state).toBe("done");
      expect(s.daemon.actions).toEqual([{ op: "chat.choose", botId: "B1", args: { messageId: "a1", index } }]);
      expect(s.daemon.limits!.lifeMs).toBe(APPROVAL_LIFE_MS);
      expect(s.daemon.limits!.allowed()).toBe(true);
      s.devices.revoke(s.device.id);
      expect(s.daemon.limits!.allowed()).toBe(false);
    }
  });

  it("is the only way: chat.choose and chat.answer still refuse an approval", async () => {
    const s = setup();
    expect(await s.gateway.call(s.device.id, "chat.choose", { botId: "B1", messageId: "a1", index: 0, key: "key-choose-1" })).toMatchObject(refused("not_answerable"));
    expect(await s.gateway.call(s.device.id, "chat.answer", { botId: "B1", messageId: "a1", text: "yes", key: "key-answer-9" })).toMatchObject(refused("not_answerable"));
    expect(s.daemon.actions).toEqual([]);
    // Also one whose buttons name no action (an older record): it is the approval mark that refuses it.
    const old = setup(undefined, [card("a1", undefined, { choices: [choice("Allow", null), choice("Deny", null)] })]);
    expect(await old.gateway.call(old.device.id, "chat.choose", { botId: "B1", messageId: "a1", index: 0, key: "key-choose-2" })).toMatchObject(refused("not_answerable"));
    expect(await old.gateway.call(old.device.id, "chat.answer", { botId: "B1", messageId: "a1", text: "yes", key: "key-answer-8" })).toMatchObject(refused("not_answerable"));
    expect(old.daemon.actions).toEqual([]);
  });

  it("takes one answer per card: another tap is refused while the card still reads open", async () => {
    const s = setup();
    const view = await shown(s);
    expect(ok<ActionReceipt>(await s.gateway.call(s.device.id, "approval.answer", answerArgs(view, 0, "key-first-001"))).state).toBe("done");
    expect(await s.gateway.call(s.device.id, "approval.answer", answerArgs(view, 2, "key-second-01"))).toMatchObject(refused("already_answered"));
    expect(s.daemon.actions).toHaveLength(1);
  });

  it("refuses cards that are no tool approval: plugin, component, install, an ordinary question", async () => {
    const plain = [choice("Install", "allowOnce"), choice("Cancel", "deny")];
    const s = setup(undefined, [
      line("p", permissionText("Bash", "ls"), { choices: plain, chosen: null }), // no `approval`: whatever it reads as
      line("i", "Install the plugin?", { choices: [choice("Install", null)], chosen: null }),
      line("q", "Which way?", { choices: [choice("Fast", null)], chosen: null }),
    ]);
    for (const [at, id] of ["p", "i", "q"].entries()) {
      expect(await s.gateway.call(s.device.id, "approval.answer", { botId: "B1", messageId: id, index: 0, action: "allowOnce", hash: "h".repeat(43), key: `key-other-${at}` })).toMatchObject(refused("not_answerable"));
    }
    for (const op of ["component.approve", "plugins.approve", "install.approve", "shell.done", "settings.set"]) expect(await s.gateway.call(s.device.id, op, {})).toMatchObject(refused("forbidden"));
    expect(s.daemon.actions).toEqual([]);
  });

  it("refuses a card that changed, another button than the one shown, the wrong message or bot, and an answered one", async () => {
    const s = setup();
    const view = await shown(s);
    const args = answerArgs(view, 0, "key-unused-0");
    expect(await s.gateway.call(s.device.id, "approval.answer", { ...args, action: "deny", key: "key-action-1" })).toMatchObject(refused("bad_request"));
    expect(await s.gateway.call(s.device.id, "approval.answer", { ...args, index: 9, key: "key-index-01" })).toMatchObject(refused("bad_request"));
    expect(await s.gateway.call(s.device.id, "approval.answer", { ...args, messageId: "nope", key: "key-message1" })).toMatchObject(refused("not_found"));
    expect(await s.gateway.call(s.device.id, "approval.answer", { ...args, botId: "B2", key: "key-bot-0001" })).toMatchObject(refused("not_found"));
    s.daemon.chats.set("B1", [card("a1", permissionText("Bash", "rm -rf /"))]);
    expect(await s.gateway.call(s.device.id, "approval.answer", { ...args, key: "key-changed1" })).toMatchObject(refused("changed"));
    // Answered on the Mac, or expired: closed either way.
    s.daemon.chats.set("B1", [card("a1", undefined, { chosen: 2 })]);
    expect(await s.gateway.call(s.device.id, "approval.answer", { ...args, key: "key-answered" })).toMatchObject(refused("already_answered"));
    s.daemon.chats.set("B1", [card("a1", undefined, { answer: "The user did not answer in time" })]);
    expect(await s.gateway.call(s.device.id, "approval.answer", { ...args, key: "key-expired1" })).toMatchObject(refused("already_answered"));
    expect(await shown(s)).toMatchObject({ answerable: false, closed: "The user did not answer in time" });
    expect(s.daemon.actions).toEqual([]);
  });

  it("sends nothing out of scope, revoked, or revoked between the checks and dispatch", async () => {
    const full = setup();
    const view = await shown(full);
    const scoped = setup({ bots: ["B2"], project: null });
    expect(await scoped.gateway.call(scoped.device.id, "approval.answer", answerArgs(view, 0, "key-scope-01"))).toMatchObject(refused("not_found"));
    const late = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices: full.devices, journal: full.journal, daemon: full.daemon, beforeDispatch: () => { new DeviceStore(full.dir).revoke(full.device.id); } });
    expect(await late.call(full.device.id, "approval.answer", answerArgs(view, 0, "key-late-001"))).toMatchObject(refused("revoked"));
    expect(await full.gateway.call(full.device.id, "approval.answer", answerArgs(view, 0, "key-after-01"))).toMatchObject(refused("revoked"));
    expect([...full.daemon.actions, ...scoped.daemon.actions]).toEqual([]);
  });

  it("gives up an approval still waiting when the agent restarts, before anything connects", async () => {
    const s = setup();
    s.daemon.hold = true;
    expect(ok<ActionReceipt>(await s.gateway.call(s.device.id, "approval.answer", answerArgs(await shown(s), 0, "key-pending1"))).state).toBe("pending");
    const after = new FakeDaemon();
    after.stored = [{ slot: "slot-1", print: null as never, createdAt: Date.now() }] as never;
    new RemoteGateway({ hostId: "H1", hostName: "Mac", devices: s.devices, journal: new Journal(s.dir), daemon: after });
    expect(after.abandoned).toEqual(["slot-1"]);
  });
});
