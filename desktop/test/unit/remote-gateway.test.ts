// Remote v1's gateway (src/remote/gateway.ts, docs/remote-v1.md) over a scripted botlingd: only the whitelisted
// operations; approvals and multi-choice questions are never answerable remotely; a decision takes effect once whatever
// the keys or tabs; a device revoked at the last moment sends nothing; scopes isolate bots and projects; a restarted
// agent keeps its receipts and never dispatches again; answers are paged to fit one relay frame. Delivery: a receipt asked
// while the action is still being checked is pending (never unknown); a refusal is the key's outcome for good; the outbox
// slot is journaled the moment the outbox holds it; a restart ties pending entries to the stored outbox by slot or print,
// fails only what never reached the outbox, and never resends or unlocks a line by time. Change notices: the bot an
// action is for is followed only once every check passed (scope, the line, the last-moment device check), and again for
// the same key asked while its outcome is pending (a resend), never for a refused or settled one.
// Charts (`render.get`): only a snapshot a line of the bot's chat (in the device's scope, among the lines a read can
// show) names, read by that line; out of scope, not in the chat, another bot's, a bad id: refused with nothing read; one
// over a frame is `too_large` (the largest that fits passes); a device revoked while it was read gets nothing.
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { MAX_D_BYTES, MAX_LINE_CHARS, type ActionReceipt, type RemoteChat, type RemoteRenderDoc } from "../../src/remote/wire";
import { actionPrint } from "../../src/remote/action";
import { DaemonLink, lastOwnStep } from "../../src/remote/daemon-port";
import { FakeDaemon, fakeBot, gate, line, record, renderKey } from "../remote-fakes";
import { until } from "../helpers";

function setup(scope: DeviceScope = { bots: "*", project: null }, prepare?: (daemon: FakeDaemon, journal: Journal, deviceId: string) => void, now?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), "remote-gw-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.chats.set("B1", [
    line("q1", "Which way?", { choices: [{ label: "Fast", detail: null, recommended: true, action: null }, { label: "Slow", detail: null, recommended: false, action: null }], chosen: null }),
    line("a1", "Run tool?", { choices: [{ label: "Allow", detail: null, recommended: false, action: "allowOnce" }, { label: "Deny", detail: null, recommended: false, action: "deny" }], approval: { tool: "Bash", expires: null } }),
    line("g1", "Two things", { questions: [{ question: "Colour?", multiple: false, options: [{ label: "Red", detail: null, recommended: false, action: null }, { label: "Blue", detail: null, recommended: false, action: null }] }] }),
    line("m1", "Pick many", { questions: [{ question: "Which?", multiple: true, options: [{ label: "A", detail: null, recommended: false, action: null }, { label: "B", detail: null, recommended: false, action: null }] }] }),
  ]);
  const journal = new Journal(dir);
  prepare?.(daemon, journal, device.id);
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal, daemon, ...(now ? { now } : {}) });
  return { dir, devices, device, daemon, journal, gateway };
}

const receipt = (result: { ok: boolean; result?: unknown }) => result.result as ActionReceipt;

/** The result of a call that must succeed (fails the test with the error otherwise). */
function resultOf(answer: CallResult): unknown {
  expect(answer).toMatchObject({ ok: true });
  if (!answer.ok) throw new Error(`call failed: ${answer.error.code} ${answer.error.message}`);
  return answer.result;
}

describe("remote v1 gateway", () => {
  it("answers only the whitelisted operations", async () => {
    const { gateway, device, daemon } = setup();
    for (const op of ["turn.start", "component.approve", "settings.set", "cmd", "req", "shell.done", "admin", "files.add", "plugins.secret", "chat.ignoreQuestion"]) {
      expect(await gateway.call(device.id, op, {}), op).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
    expect(await gateway.call(device.id, "chat.send", { botId: "B1", text: "hi" })).toMatchObject({ ok: false, error: { code: "bad_request" } }); // no key
    expect(daemon.actions).toEqual([]);
  });

  it("marks a chat read only for a bot the device sees, through its newest line, and never for a device revoked meanwhile", async () => {
    const { gateway, device, daemon, devices } = setup();
    const mark = (args: Record<string, unknown>) => gateway.call(device.id, "chat.markRead", args);
    expect(await mark({ botId: "nobody", through: "m1" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await mark({ botId: "B1", through: "m1", upTo: "x" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(await mark({ botId: "B1" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    // A line newer than what the page showed: the mark would clear it unseen.
    expect(await mark({ botId: "B1", through: "g1" })).toMatchObject({ ok: false, error: { code: "changed" } });
    expect(daemon.marked).toEqual([]);
    expect(await mark({ botId: "B1", through: "m1" })).toEqual({ ok: true, result: { botId: "B1" } });
    expect(daemon.marked).toEqual(["B1"]);
    let open = () => {};
    daemon.readGate = new Promise<void>((resolve) => { open = resolve; });
    const late = mark({ botId: "B1", through: "m1" });
    devices.revoke(device.id);
    open();
    expect(await late).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.marked).toEqual(["B1"]);
  });

  it("marks nothing for a device revoked while the chat's lines are read", async () => {
    const { gateway, device, daemon, devices } = setup();
    const lines = daemon.lines.bind(daemon);
    daemon.lines = async (botId) => { const read = await lines(botId); devices.revoke(device.id); return read; };
    expect(await gateway.call(device.id, "chat.markRead", { botId: "B1", through: "m1" })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.marked).toEqual([]);
  });

  it("marks nothing for a bot outside the device's scope", async () => {
    const { gateway, device, daemon } = setup({ bots: ["B1"], project: null });
    expect(await gateway.call(device.id, "chat.markRead", { botId: "B2", through: "m1" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(daemon.marked).toEqual([]);
  });

  it("shows approvals and multi-choice questions as answered elsewhere and refuses them", async () => {
    const { gateway, device, daemon } = setup();
    const read = await gateway.call(device.id, "chat.read", { botId: "B1" });
    const lines = (resultOf(read) as RemoteChat).lines;
    expect(lines.find((l) => l.id === "q1")).toMatchObject({ answerable: true, choices: [{ label: "Fast" }, { label: "Slow" }] });
    expect(lines.find((l) => l.id === "a1")).toMatchObject({ elsewhere: true });
    expect(lines.find((l) => l.id === "a1")!.choices).toBeUndefined();
    expect(lines.find((l) => l.id === "m1")).toMatchObject({ elsewhere: true });
    expect(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "a1", index: 0, key: "k-approve-1" })).toMatchObject({ ok: false, error: { code: "not_answerable" } });
    expect(await gateway.call(device.id, "chat.answer", { botId: "B1", messageId: "m1", picks: [0], key: "k-multi-01" })).toMatchObject({ ok: false, error: { code: "not_answerable" } });
    expect(daemon.actions).toEqual([]);
  });

  it("takes one answer per question: same key from two tabs dispatches once; another key is refused", async () => {
    const { gateway, device, daemon } = setup();
    const [first, second] = await Promise.all([
      gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "tab-key-0001" }),
      gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "tab-key-0001" }),
    ]);
    expect(receipt(first)).toEqual({ key: "tab-key-0001", state: "done" });
    expect(receipt(second)).toEqual({ key: "tab-key-0001", state: "done" });
    expect(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 1, key: "other-key-02" })).toMatchObject({ ok: false, error: { code: "already_answered" } });
    // Two different keys at once on a fresh question: exactly one goes through.
    const both = await Promise.all([
      gateway.call(device.id, "chat.answer", { botId: "B1", messageId: "g1", picks: [0], key: "race-key-a01" }),
      gateway.call(device.id, "chat.answer", { botId: "B1", messageId: "g1", picks: [1], key: "race-key-b01" }),
    ]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)).toMatchObject({ error: { code: "already_answered" } });
    expect(daemon.actions.map((a) => a.op)).toEqual(["chat.choose", "chat.answer"]);
    // The same words sent twice with two keys are two messages (only a repeated key is one).
    await gateway.call(device.id, "chat.send", { botId: "B1", text: "same", key: "send-key-001" });
    await gateway.call(device.id, "chat.send", { botId: "B1", text: "same", key: "send-key-002" });
    await gateway.call(device.id, "chat.send", { botId: "B1", text: "same", key: "send-key-002" });
    expect(daemon.actions.filter((a) => a.op === "chat.send")).toHaveLength(2);
  });

  it("sends nothing for a device revoked after its checks and before dispatch", async () => {
    const { dir, devices, device, daemon, journal } = setup();
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal, daemon, beforeDispatch: () => { new DeviceStore(dir).revoke(device.id); } });
    expect(await gateway.call(device.id, "chat.send", { botId: "B1", text: "late", key: "late-key-001" })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.actions).toEqual([]);
    // The refusal is the key's outcome: asked again, it is still refused and still sends nothing.
    expect(journal.get(`${device.id}:late-key-001`)).toMatchObject({ state: "failed", error: { code: "revoked" } });
    expect(await gateway.call(device.id, "bots.list", {})).toMatchObject({ ok: false, error: { code: "revoked" } });
  });

  it("isolates bots by the device's scope (ids, project folder)", async () => {
    const byId = setup({ bots: ["B1"], project: null });
    expect((resultOf(await byId.gateway.call(byId.device.id, "bots.list", {})) as { bots: Array<{ id: string }> }).bots.map((b) => b.id)).toEqual(["B1"]);
    expect(await byId.gateway.call(byId.device.id, "chat.read", { botId: "B2" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await byId.gateway.call(byId.device.id, "chat.send", { botId: "B2", text: "x", key: "scope-key-01" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    const byProject = setup({ bots: "*", project: "/other" });
    expect((resultOf(await byProject.gateway.call(byProject.device.id, "bots.list", {})) as { bots: Array<{ id: string }> }).bots.map((b) => b.id)).toEqual(["B2"]);
    expect(byId.daemon.actions).toEqual([]);
  });

  it("keeps receipts across an agent restart and never dispatches a key again; a pending action settles by its slot", async () => {
    const { dir, devices, device, daemon } = setup();
    daemon.hold = true;
    const first = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
    expect(receipt(await first.call(device.id, "chat.send", { botId: "B1", text: "hello", key: "keep-key-001" }))).toEqual({ key: "keep-key-001", state: "pending" });
    daemon.deliver();
    expect(receipt(await first.call(device.id, "receipt", { key: "keep-key-001" }))).toEqual({ key: "keep-key-001", state: "done" });
    const restarted = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
    expect(receipt(await restarted.call(device.id, "chat.send", { botId: "B1", text: "hello", key: "keep-key-001" }))).toEqual({ key: "keep-key-001", state: "done" });
    expect(receipt(await restarted.call(device.id, "receipt", { key: "never-sent-1" }))).toEqual({ key: "never-sent-1", state: "unknown" });
    expect(daemon.actions).toHaveLength(1);
    expect(statSync(join(dir, "journal.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "devices.json")).mode & 0o777).toBe(0o600);
  });

  it("pages a long chat by its serialized size and cuts a very long line", async () => {
    const { gateway, device, daemon } = setup();
    daemon.chats.set("B1", Array.from({ length: 60 }, (_, i) => line(`l${i}`, "字".repeat(i === 59 ? MAX_LINE_CHARS + 500 : 6_000))));
    const read = await gateway.call(device.id, "chat.read", { botId: "B1", limit: 60 });
    const chat = resultOf(read) as RemoteChat;
    expect(Buffer.byteLength(JSON.stringify({ t: "res", id: "x", ok: true, result: chat }))).toBeLessThanOrEqual(MAX_D_BYTES);
    expect(chat.more).toBe(true);
    expect(chat.lines.at(-1)).toMatchObject({ id: "l59", cut: true });
    expect(chat.lines.at(-1)!.text.length).toBe(MAX_LINE_CHARS);
  });

  it("sends a relay line (a worker's note, work handed over) as `relay`, not as the bot's own reply", async () => {
    // A real iPhone (2026-12-16): every "Note from worker …" line came as a bot bubble; the computer draws relay lines apart.
    const { gateway, device, daemon } = setup();
    daemon.chats.set("B1", [line("n1", 'Note from worker "importer": done', { role: "relay" }), line("r1", "Reply"), line("u1", "hi", { role: "user" })]);
    const chat = resultOf(await gateway.call(device.id, "chat.read", { botId: "B1" })) as RemoteChat;
    expect(chat.lines.map((l) => [l.id, l.role])).toEqual([["n1", "relay"], ["r1", "bot"], ["u1", "user"]]);
  });

  it("fits a host's long bot list into one frame: finished workers go first, then waiting items, every bot stays", async () => {
    // A real host (2026-12-16): ~86 bots, most with 30 finished worker rows, came to more than one frame, so the page
    // got `too_large` and showed no bot at all.
    const { gateway, device, daemon } = setup();
    const row = (id: string, status: "running" | "completed", endedAt: number | null = 2) => ({ id, title: "工".repeat(400), status, head: "claude", startedAt: 1, endedAt, waitingOn: null });
    // Oldest first, as the core lists them; the running row sits in the middle.
    const rows = (b: number) => [...Array.from({ length: 20 }, (_, w) => row(`w${b}-${w}`, "completed")), row(`r${b}`, "running", null), ...Array.from({ length: 20 }, (_, w) => row(`w${b}-${20 + w}`, "completed"))];
    daemon.bots_ = Array.from({ length: 90 }, (_, b) => fakeBot(`B${b}`, `bot ${b}`, { subagentRows: rows(b) } as never));
    const ask = (waiting: number) => {
      daemon.waiting_ = { items: Array.from({ length: waiting }, (_, i) => ({ botId: `B${i % 90}`, messageId: `m${i}`, text: "問".repeat(400) })), doing: {} };
      return gateway.call(device.id, "bots.list", {});
    };
    type List = { bots: Array<{ id: string; workers: Array<{ id: string; status: string }> }>; waiting: unknown[]; cut?: boolean };
    const fits = (list: List) => Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: list })) <= MAX_D_BYTES;
    // Finished workers go; every running one and every waiting item stay, and the list does not call itself cut.
    const first = resultOf(await ask(20)) as List;
    expect(fits(first)).toBe(true);
    expect(first.cut).toBeUndefined();
    expect(first.bots.map((b) => b.id)).toEqual(daemon.bots_.map((b) => b.id));
    expect(first.bots.map((b) => b.workers.map((w) => w.id))).toEqual(daemon.bots_.map((_, b) => [`r${b}`]));
    expect(first.waiting).toHaveLength(20);
    // Many waiting items too: still one frame, still every bot.
    const second = resultOf(await ask(200)) as List;
    expect(fits(second)).toBe(true);
    expect(second.cut).toBe(true);
    expect(second.bots.map((b) => b.id)).toEqual(daemon.bots_.map((b) => b.id));
    expect(second.waiting.length).toBeGreaterThan(0);
    // A list that fits is sent whole and not marked cut; past 30 rows the newest finished ones and the running one show.
    daemon.bots_ = [fakeBot("B1", "alpha", { subagentRows: rows(1) } as never)];
    daemon.waiting_ = { items: [{ botId: "B1", messageId: "q1", text: "Which way?" }], doing: {} };
    const small = resultOf(await gateway.call(device.id, "bots.list", {})) as List;
    expect(small.cut).toBeUndefined();
    expect(small.bots[0]!.workers.map((w) => w.id)).toEqual([...Array.from({ length: 9 }, (_, w) => `w1-${11 + w}`), "r1", ...Array.from({ length: 20 }, (_, w) => `w1-${20 + w}`)]);
    expect(small.waiting).toHaveLength(1);
  });

  it("trims the Idle group's finished workers first and keeps the rows' last sentences, without calling the list cut", async () => {
    // A real host (2026-12-23): 59 bots, 48 idle. Every row lost its second line and the page said the list was cut.
    const { gateway, device, daemon } = setup();
    const rows = (b: number) => Array.from({ length: 12 }, (_, w) => ({ id: `w${b}-${w}`, title: "工".repeat(150), status: "completed", head: "claude", startedAt: 1, endedAt: 2, waitingOn: null }));
    daemon.bots_ = Array.from({ length: 50 }, (_, b) => fakeBot(`B${b}`, `bot ${b}`, { subagentRows: rows(b), lastActivity: "2026-12-23T00:00:00.000Z" } as never));
    daemon.look_ = { pinned: [], idle: daemon.bots_.slice(2).map((b) => b.id), colors: {} };
    for (const bot of daemon.bots_) daemon.chats.set(bot.id, [line(`n-${bot.id}`, "done for today")]);
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as { bots: Array<{ idle?: boolean; last?: string; workers: unknown[] }>; cut?: boolean };
    expect(Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: list }))).toBeLessThanOrEqual(MAX_D_BYTES);
    expect(list.cut).toBeUndefined();
    expect(list.bots.filter((b) => b.idle).map((b) => b.workers.length)).toEqual(Array(48).fill(3));
    expect(list.bots.filter((b) => !b.idle).map((b) => b.workers.length)).toEqual([12, 12]);
    expect(list.bots.filter((b) => b.last === "done for today").length).toBeGreaterThan(0);
  });

  it("halves the waiting items when they alone overflow the frame, and keeps every bot", async () => {
    const { gateway, device, daemon } = setup();
    daemon.bots_ = Array.from({ length: 10 }, (_, b) => fakeBot(`B${b}`, `bot ${b}`));
    // A control character is 6 bytes once JSON-escaped: 100 items of 400 come to about 240 KB.
    daemon.waiting_ = { items: Array.from({ length: 100 }, (_, i) => ({ botId: `B${i % 10}`, messageId: `m${i}`, text: "\u0001".repeat(400) })), doing: {} };
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as { bots: Array<{ id: string }>; waiting: unknown[]; cut?: boolean };
    expect(Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: list }))).toBeLessThanOrEqual(MAX_D_BYTES);
    expect(list.cut).toBe(true);
    expect(list.bots.map((b) => b.id)).toEqual(daemon.bots_.map((b) => b.id));
    expect(list.waiting.length).toBeGreaterThan(0);
    expect(list.waiting.length).toBeLessThan(100);
  });

  it("as a last resort leaves out the last bots, so the list always fits one frame", async () => {
    const { gateway, device, daemon } = setup();
    daemon.bots_ = Array.from({ length: 150 }, (_, b) => fakeBot(`B${b}`, "名".repeat(200), { job: "工".repeat(400), problem: "工".repeat(400) }));
    daemon.waiting_ = { items: [], doing: Object.fromEntries(daemon.bots_.map((b) => [b.id, "做".repeat(400)])) };
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as { bots: Array<{ id: string }>; cut?: boolean };
    expect(Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: list }))).toBeLessThanOrEqual(MAX_D_BYTES);
    expect(list.cut).toBe(true);
    expect(list.bots.length).toBeGreaterThanOrEqual(1);
    expect(list.bots.length).toBeLessThan(150);
    // The ones kept are the first ones, in their order.
    expect(list.bots.map((b) => b.id)).toEqual(daemon.bots_.slice(0, list.bots.length).map((b) => b.id));
  });

  it("carries what the phone page shows: a waiting question with its options, pins and face colours, Maintainer, a worker's engine and last step", async () => {
    let time = 1_000;
    const { gateway, device, daemon } = setup(undefined, undefined, () => time);
    const row = (id: string, status: "running" | "completed", over: Record<string, unknown> = {}) => ({ id, title: `job ${id}`, status, head: "claude", startedAt: 1, endedAt: status === "running" ? null : 2, waitingOn: null, ...over });
    daemon.bots_ = [
      fakeBot("B0", "Main bot", { role: "main", avatar: "circle", lastActivity: "2026-12-16T10:00:00.000Z" } as never),
      fakeBot("B1", "alpha", { avatar: "circle", maintainer: true, subagentRows: [row("w1", "running", { workerEngine: "codex" }), row("w2", "running"), row("w3", "completed")] } as never),
      fakeBot("B2", "beta", { avatar: "square" }),
    ];
    // A held colour counts only while the bot keeps the shape it was settled on (avatars.ts heldBotColors).
    daemon.look_ = { pinned: ["B2"], colors: { B1: { avatar: "circle", color: "#00A37A" }, B2: { avatar: "star", color: "#E040C8" } } };
    daemon.steps_.set("B1/w1", `Read ${"x".repeat(300)}`);
    daemon.chats.set("B1", [
      line("q1", "Context first.\n\nWhich way?", { choices: [{ label: "Fast", detail: "quick", recommended: true, action: null }, { label: "Slow", detail: null, recommended: false, action: null }], chosen: null }),
      line("a1", "Run tool?", { choices: [{ label: "Allow", detail: null, recommended: false, action: "allowOnce" }], approval: { tool: "Bash", expires: null } }),
      line("g1", "Two things", { questions: [{ question: "Colour?", multiple: false, options: [{ label: "Red", detail: null, recommended: false, action: null }, { label: "Blue", detail: null, recommended: true, action: null }] }] }),
    ]);
    daemon.waiting_ = { items: [
      { botId: "B1", messageId: "q1", text: "1. Fast / 2. Slow", at: "2026-12-16T09:00:00.000Z" },
      { botId: "B1", messageId: "a1", text: "Run tool?" },
      { botId: "B1", messageId: "g1", text: "1. Colour?" },
      { botId: "B1", messageId: "gone", text: "An older question" },
      { botId: "B2", messageId: null, text: "From memory.md" },
    ], doing: {} };
    type List = { bots: Array<Record<string, unknown> & { workers: Array<Record<string, unknown>> }>; waiting: Array<Record<string, unknown>> };
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as List;
    expect(list.bots.map((b) => [b.id, b.pinned, b.color, b.maintainer, b.lastAt])).toEqual([
      ["B0", false, null, false, "2026-12-16T10:00:00.000Z"], ["B1", false, "#00A37A", true, null], ["B2", true, null, false, null],
    ]);
    const workers = list.bots[1]!.workers;
    expect(workers.map((w) => [w.id, w.engine, w.step])).toEqual([["w1", "codex", `Read ${"x".repeat(195)}`], ["w2", "claude", null], ["w3", "claude", null]]);
    // Only running workers' steps are read.
    expect(daemon.stepReads.sort()).toEqual(["B1/w1", "B1/w2"]);
    expect(list.waiting).toEqual([
      { botId: "B1", messageId: "q1", text: "1. Fast / 2. Slow", at: "2026-12-16T09:00:00.000Z", answerable: true, question: "Which way?",
        choices: [{ label: "Fast", detail: "quick", recommended: true }, { label: "Slow", detail: null, recommended: false }] },
      // An approval is answered on the computer: no options go out for it.
      { botId: "B1", messageId: "a1", text: "Run tool?", at: null, answerable: false },
      { botId: "B1", messageId: "g1", text: "1. Colour?", at: null, answerable: true, question: "Two things",
        questions: [{ question: "Colour?", options: [{ label: "Red", detail: null, recommended: false }, { label: "Blue", detail: null, recommended: true }] }] },
      // Not among the lines botlingd holds: as before (its text, answered in the chat).
      { botId: "B1", messageId: "gone", text: "An older question", at: null, answerable: true },
      { botId: "B2", messageId: null, text: "From memory.md", at: null, answerable: false },
    ]);
    // One chat read per bot with questions; reading a question follows nothing (the 8 followed bots stay the devices').
    expect(daemon.peeks).toEqual(["B1"]);
    expect(daemon.followed).toEqual([]);
    // Asked again: a question's options are kept (a line's options do not change); a new question is read.
    await gateway.call(device.id, "bots.list", {});
    expect(daemon.peeks).toEqual(["B1"]);
    daemon.waiting_.items.push({ botId: "B2", messageId: "n1", text: "New?" });
    await gateway.call(device.id, "bots.list", {});
    expect(daemon.peeks).toEqual(["B1", "B2"]);
    // botlingd failing these reads still gives the list (pins and colours as last read; no step, a step kept from before being read again once old).
    time += 10_000;
    daemon.look = async () => { throw new Error("no settings"); };
    daemon.lastStep = async () => { throw new Error("no worker"); };
    const plain = resultOf(await gateway.call(device.id, "bots.list", {})) as List;
    expect(plain.bots.map((b) => [b.pinned, b.color])).toEqual([[false, null], [false, "#00A37A"], [true, null]]);
    expect(plain.bots[1]!.workers[0]!.step).toBeNull();
  });

  it("says each bot's place in the desktop's left column: pin order, the Idle group and its order (ids compared case-insensitively); Main bot, Maintainer and sub bots are never idle", async () => {
    const { gateway, device, daemon } = setup();
    daemon.bots_ = [
      fakeBot("MB", "Main bot", { role: "main" } as never), fakeBot("M1", "Maintainer", { maintainer: true } as never),
      fakeBot("ab-1", "one"), fakeBot("ab-2", "two"), fakeBot("S1", "sub", { parent: "ab-2" } as never),
    ];
    daemon.look_ = { pinned: ["AB-2", "AB-1"], idle: ["AB-1", "M1", "MB", "S1"], colors: {} };
    const places = async () => (resultOf(await gateway.call(device.id, "bots.list", {})) as { bots: Array<{ id: string; pinned?: boolean; idle?: boolean; rank?: number }> })
      .bots.map((b) => [b.id, b.pinned, b.idle, b.rank]);
    expect(await places()).toEqual([["MB", false, false, undefined], ["M1", false, false, undefined], ["ab-1", true, true, 0], ["ab-2", true, false, 0], ["S1", false, false, undefined]]);
    // The settings not read once: the look read before is kept, nothing moves.
    const before = await places();
    const look = daemon.look;
    daemon.look = async () => { throw new Error("settings not read"); };
    expect(await places()).toEqual(before);
    daemon.look = look;
    // An app without the setting: nothing is said about Idle, so the page groups as before.
    daemon.look_ = { pinned: ["AB-2"], colors: {} };
    expect((await places()).map((row) => row[2])).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it("fits the largest list with options and steps into one frame: option details go first, then options from the last question up, running workers (12 with their last step) and every bot stay", async () => {
    const { gateway, device, daemon } = setup();
    const running = (b: number) => ({ id: `r${b}`, title: "工".repeat(400), status: "running", head: "claude", startedAt: 1, endedAt: null, waitingOn: null });
    daemon.bots_ = Array.from({ length: 60 }, (_, b) => fakeBot(`B${b}`, `bot ${b}`, { subagentRows: [running(b)] } as never));
    for (let b = 0; b < 60; b++) daemon.steps_.set(`B${b}/r${b}`, "步".repeat(400));
    const choice = (i: number) => ({ label: "選".repeat(400), detail: "細".repeat(400), recommended: i === 0, action: null });
    for (let i = 0; i < 30; i++) daemon.chats.set(`B${i}`, [line(`m${i}`, "問".repeat(2_000), { choices: Array.from({ length: 12 }, (_, c) => choice(c)), chosen: null })]);
    daemon.waiting_ = { items: Array.from({ length: 30 }, (_, i) => ({ botId: `B${i}`, messageId: `m${i}`, text: "問".repeat(400) })), doing: {} };
    type Choice = { label: string; detail: string | null };
    type List = { bots: Array<{ id: string; workers: Array<{ id: string; step: string | null }> }>; waiting: Array<{ question?: string; choices?: Choice[] }>; cut?: boolean };
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as List;
    expect(Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: list }))).toBeLessThanOrEqual(MAX_D_BYTES);
    expect(list.cut).toBe(true);
    expect(list.bots.map((b) => b.id)).toEqual(daemon.bots_.map((b) => b.id));
    expect(list.bots.every((b) => b.workers.length === 1)).toBe(true);
    // Last steps are read for the 12 newest running workers only, each cut to 200 characters.
    const steps = list.bots.map((b) => b.workers[0]!.step).filter((step) => step !== null);
    expect(steps).toEqual(Array.from({ length: 12 }, () => "步".repeat(200)));
    expect(list.waiting).toHaveLength(30);
    // Each sent text is cut to its length (question 400, label 200); no detail survives; options stay on the first ones.
    const withChoices = list.waiting.filter((item) => item.choices);
    expect(withChoices.length).toBeGreaterThan(0);
    expect(withChoices.length).toBeLessThan(30);
    expect(list.waiting.slice(0, withChoices.length).every((item) => item.choices && item.question?.length === 400)).toBe(true);
    expect(list.waiting.slice(withChoices.length).every((item) => !item.choices && item.question === undefined)).toBe(true);
    expect(withChoices.flatMap((item) => item.choices!).every((c) => c.detail === null && c.label.length === 200)).toBe(true);
  });

  type Waiting = { waiting: Array<Record<string, unknown>> };
  const ask = (id: string, question: string, labels: string[]) =>
    line(id, question, { choices: labels.map((label) => ({ label, detail: null, recommended: false, action: null })), chosen: null });

  it("a failing question read still gives the list: that question goes as its text alone, and is read again next time", async () => {
    const { gateway, device, daemon } = setup();
    daemon.waiting_ = { items: [{ botId: "B1", messageId: "q1", text: "1. Fast / 2. Slow" }], doing: {} };
    const lines = daemon.lines.bind(daemon);
    daemon.lines = async () => { throw new Error("chat.open failed"); };
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as Waiting;
    expect(list.waiting).toEqual([{ botId: "B1", messageId: "q1", text: "1. Fast / 2. Slow", at: null, answerable: true }]);
    daemon.lines = lines;
    const again = resultOf(await gateway.call(device.id, "bots.list", {})) as Waiting;
    expect(again.waiting[0]).toMatchObject({ question: "Which way?", choices: [{ label: "Fast" }, { label: "Slow" }] });
  });

  it("reads questions only for the bots in the device's scope", async () => {
    const { gateway, device, daemon } = setup({ bots: ["B1"], project: null });
    daemon.chats.set("B2", [ask("x1", "Secret?", ["Yes", "No"])]);
    daemon.waiting_ = { items: [{ botId: "B2", messageId: "x1", text: "Secret?" }, { botId: "B1", messageId: "q1", text: "Which way?" }], doing: {} };
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as Waiting;
    expect(daemon.peeks).toEqual(["B1"]);
    expect(list.waiting.map((item) => item.botId)).toEqual(["B1"]);
  });

  it("reads at most 12 bots' questions a list; the rest are read on the next one", async () => {
    const { gateway, device, daemon } = setup();
    daemon.bots_ = Array.from({ length: 14 }, (_, b) => fakeBot(`B${b}`, `bot ${b}`));
    for (let b = 0; b < 14; b++) daemon.chats.set(`B${b}`, [ask(`m${b}`, `Question ${b}?`, ["Yes", "No"])]);
    daemon.waiting_ = { items: Array.from({ length: 14 }, (_, b) => ({ botId: `B${b}`, messageId: `m${b}`, text: `Question ${b}?` })), doing: {} };
    const first = resultOf(await gateway.call(device.id, "bots.list", {})) as Waiting;
    expect(daemon.peeks).toHaveLength(12);
    expect(first.waiting.filter((item) => item.choices)).toHaveLength(12);
    const second = resultOf(await gateway.call(device.id, "bots.list", {})) as Waiting;
    expect(daemon.peeks).toHaveLength(14);
    expect(new Set(daemon.peeks).size).toBe(14);
    expect(second.waiting.filter((item) => item.choices)).toHaveLength(14);
  });

  it("a question that stopped waiting is read again if the same line waits again (no stale options)", async () => {
    const { gateway, device, daemon } = setup();
    const item = { botId: "B1", messageId: "q1", text: "Which way?" };
    daemon.waiting_ = { items: [item], doing: {} };
    await gateway.call(device.id, "bots.list", {});
    daemon.waiting_ = { items: [], doing: {} };
    await gateway.call(device.id, "bots.list", {});
    daemon.chats.set("B1", [ask("q1", "Which road now?", ["North", "South"])]);
    daemon.waiting_ = { items: [item], doing: {} };
    const list = resultOf(await gateway.call(device.id, "bots.list", {})) as Waiting;
    expect(daemon.peeks).toEqual(["B1", "B1"]);
    expect(list.waiting[0]).toMatchObject({ question: "Which road now?", choices: [{ label: "North" }, { label: "South" }] });
  });

  it("reads a worker's last step again only once 10 s have passed", async () => {
    let time = 0;
    const { gateway, device, daemon } = setup(undefined, undefined, () => time);
    const row = { id: "w1", title: "job", status: "running", head: "claude", startedAt: 1, endedAt: null, waitingOn: null };
    daemon.bots_ = [fakeBot("B1", "alpha", { subagentRows: [row] } as never)];
    daemon.steps_.set("B1/w1", "Read a.ts");
    type Steps = { bots: Array<{ workers: Array<{ step: string | null }> }> };
    const step = async () => (resultOf(await gateway.call(device.id, "bots.list", {})) as Steps).bots[0]!.workers[0]!.step;
    expect(await step()).toBe("Read a.ts");
    daemon.steps_.set("B1/w1", "Edit b.ts");
    time = 9_999;
    expect(await step()).toBe("Read a.ts");
    expect(daemon.stepReads).toEqual(["B1/w1"]);
    time = 10_000;
    expect(await step()).toBe("Edit b.ts");
    expect(daemon.stepReads).toEqual(["B1/w1", "B1/w1"]);
  });

  it("a worker's last step is its own: the owner's words queued for it are skipped", () => {
    expect(lastOwnStep([{ title: "Read a.ts" }, { title: "Edit b.ts", queued: false }, { title: "please stop", queued: true }])).toBe("Edit b.ts");
    expect(lastOwnStep([{ title: "please stop", queued: true }])).toBeNull();
    expect(lastOwnStep([])).toBeNull();
  });
});

describe("remote v1 gateway: chat.search", () => {
  const hit = (botId: string, id: string) => ({ botId, id, role: "bot" as const, time: "", before: "", match: "word", after: "" });
  const hits = (answer: CallResult) => (resultOf(answer) as { hits: Array<{ botId: string }> }).hits.map((item) => item.botId);

  it("names only the bots in the device's scope, under the device's key, and drops a hit of any other", async () => {
    const { gateway, device, daemon } = setup({ bots: ["B1"], project: null });
    daemon.found = { hits: [hit("B1", "q1"), hit("B2", "x")], more: false };
    expect(hits(await gateway.call(device.id, "chat.search", { query: "word" }))).toEqual(["B1"]);
    expect(daemon.searchReads).toEqual([{ botIds: ["B1"], query: "word", key: device.id }]);
    for (const args of [{ query: "" }, { query: "x".repeat(101) }, { query: "word", botId: "B2" }]) {
      expect(await gateway.call(device.id, "chat.search", args), JSON.stringify(args).slice(0, 80)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
    expect(daemon.searchReads).toHaveLength(1);
  });

  it("reads the scope again after a slow search: a bot gone meanwhile and a revoked device get nothing of it", async () => {
    const { gateway, device, devices, daemon } = setup();
    daemon.found = { hits: [hit("B1", "q1"), hit("B2", "x")], more: false };
    const slow = async (meanwhile: () => void) => {
      const held = gate();
      const asked = daemon.searchReads.length;
      // Held after the bots are named to botlingd.
      const search = daemon.search.bind(daemon);
      daemon.search = async (...args) => { const found = await search(...args); await held.wait; return found; };
      const answer = gateway.call(device.id, "chat.search", { query: "word" });
      await until(() => daemon.searchReads.length > asked, { what: "the search" });
      meanwhile();
      held.open();
      daemon.search = search;
      return answer;
    };
    expect(hits(await slow(() => { daemon.bots_ = [fakeBot("B1", "alpha")]; }))).toEqual(["B1"]);
    expect(await slow(() => { devices.revoke(device.id); })).toMatchObject({ ok: false, error: { code: "revoked" } });
  });

  it("reads the device again after the last bot list: revoked or narrowed during it, it gets no hit it may not have", async () => {
    // The second read of the bot list is the one after the search; nothing is awaited after it.
    const during = async (meanwhile: (world: ReturnType<typeof setup>) => void) => {
      const world = setup();
      const { gateway, device, daemon } = world;
      daemon.found = { hits: [hit("B1", "q1"), hit("B2", "x")], more: false };
      const bots = daemon.bots.bind(daemon);
      let reads = 0;
      daemon.bots = async () => { const list = await bots(); if (++reads === 2) meanwhile(world); return list; };
      const answer = await gateway.call(device.id, "chat.search", { query: "word" });
      expect(reads).toBe(2);
      return answer;
    };
    expect(await during(({ devices, device }) => { devices.revoke(device.id); })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(hits(await during(({ devices, device }) => {
      const narrowed = { ...devices.current(device.id)!, bots: ["B2"] };
      devices.current = () => narrowed;
    }))).toEqual(["B2"]);
  });

  it("sends chat.search only to a botlingd whose welcome says it takes it", async () => {
    const sent: unknown[] = [];
    const attached = (views: Record<string, number> | null) => Object.assign(Object.create(DaemonLink.prototype), {
      link: { views }, read: async (cmd: unknown) => { sent.push(cmd); return { hits: [], more: false }; },
    }) as DaemonLink;
    for (const [views, takes] of [[null, null], [{}, false], [{ chatSearch: 0 }, false]] as const) {
      expect(attached(views).searches(), JSON.stringify(views)).toBe(takes);
      expect(await attached(views).search(["B1"], "word", 40, "phone")).toBeNull();
    }
    expect(sent).toEqual([]);
    expect(attached({ chatSearch: 1 }).searches()).toBe(true);
    expect(await attached({ chatSearch: 1 }).search(["B1"], "word", 40, "phone")).toEqual({ hits: [], more: false });
    expect(sent).toEqual([{ type: "chat.search", botIds: ["B1"], query: "word", limit: 40, key: "phone" }]);
  });

  it("says it cannot, with an older botlingd", async () => {
    const { gateway, device, daemon } = setup();
    daemon.canSearch = false;
    expect(gateway.offersSearch()).toBe(false);
    expect(await gateway.call(device.id, "chat.search", { query: "word" })).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });
});

describe("remote v1 change notices: following the bot an action is for", () => {
  it("follows only after every check passed; a resend of a pending key follows again; a refused or settled key does not", async () => {
    const { dir, devices, device, daemon, journal, gateway } = setup({ bots: ["B1"], project: null });
    // Refused: out of scope, a decision on an approval: nothing followed.
    expect(await gateway.call(device.id, "chat.send", { botId: "B2", text: "x", key: "fol-key-0001" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "a1", index: 0, key: "fol-key-0002" })).toMatchObject({ ok: false, error: { code: "not_answerable" } });
    expect(daemon.followed).toEqual([]);
    // Sent (its outcome pending): followed once.
    daemon.hold = true;
    expect(receipt(await gateway.call(device.id, "chat.send", { botId: "B1", text: "hi", key: "fol-key-0003" }))).toMatchObject({ state: "pending" });
    expect(daemon.followed).toEqual(["B1"]);
    // The same key again while pending (a resend from the page): followed again, nothing dispatched again.
    expect(receipt(await gateway.call(device.id, "chat.send", { botId: "B1", text: "hi", key: "fol-key-0003" }))).toMatchObject({ state: "pending" });
    expect(daemon.followed).toEqual(["B1", "B1"]);
    expect(daemon.actions).toHaveLength(1);
    // Settled, or the key's refusal: asked again, nothing followed.
    daemon.deliver();
    expect(receipt(await gateway.call(device.id, "chat.send", { botId: "B1", text: "hi", key: "fol-key-0003" }))).toMatchObject({ state: "done" });
    expect(receipt(await gateway.call(device.id, "chat.send", { botId: "B2", text: "x", key: "fol-key-0001" }))).toMatchObject({ state: "failed" });
    expect(daemon.followed).toEqual(["B1", "B1"]);
    // Revoked after the checks, right before dispatch: nothing followed, nothing sent.
    const late = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal, daemon, beforeDispatch: () => { new DeviceStore(dir).revoke(device.id); } });
    expect(await late.call(device.id, "chat.send", { botId: "B1", text: "late", key: "fol-key-0004" })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.followed).toEqual(["B1", "B1"]);
    expect(daemon.actions).toHaveLength(1);
  });
});

describe("remote v1 delivery: receipts in flight and across restarts", () => {
  it("answers a receipt asked while the action's checks still wait on botlingd as pending, never unknown", async () => {
    const { gateway, device, daemon } = setup();
    const slow = gate();
    daemon.readGate = slow.wait;
    const sending = gateway.call(device.id, "chat.send", { botId: "B1", text: "slow", key: "slow-key-001" });
    const choosing = gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 1, key: "slow-key-002" });
    await until(() => daemon.gatedReads >= 2, { what: "both actions' checks at the gate" });
    // A change notice while sending makes the page check receipts: both must say pending.
    daemon.changed(null);
    expect(receipt(await gateway.call(device.id, "receipt", { key: "slow-key-001" }))).toEqual({ key: "slow-key-001", state: "pending" });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "slow-key-002" }))).toEqual({ key: "slow-key-002", state: "pending" });
    // The same key again (a second tab) joins the one in flight.
    const again = gateway.call(device.id, "chat.send", { botId: "B1", text: "slow", key: "slow-key-001" });
    slow.open();
    expect(receipt(await sending)).toMatchObject({ state: "done" });
    expect(receipt(await again)).toMatchObject({ state: "done" });
    expect(receipt(await choosing)).toMatchObject({ state: "done" });
    expect(daemon.actions.map((a) => a.op)).toEqual(["chat.send", "chat.choose"]);
  });

  it("keeps a refusal as the key's outcome: the same key later sends nothing even once it could", async () => {
    const { gateway, device, daemon } = setup({ bots: ["B1", "B9"], project: null });
    expect(await gateway.call(device.id, "chat.send", { botId: "B9", text: "x", key: "refused-k-01" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    daemon.bots_.push(fakeBot("B9", "late"));
    expect(receipt(await gateway.call(device.id, "chat.send", { botId: "B9", text: "x", key: "refused-k-01" }))).toMatchObject({ state: "failed", error: { code: "not_found" } });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "refused-k-01" }))).toMatchObject({ state: "failed" });
    expect(daemon.actions).toEqual([]);
  });

  it("journals the outbox slot the moment the outbox holds the action, durably", async () => {
    const { dir, gateway, device, daemon } = setup();
    daemon.hold = true;
    expect(receipt(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "slot-key-001" }))).toEqual({ key: "slot-key-001", state: "pending" });
    const saved = new Journal(dir).get(`${device.id}:slot-key-001`);
    expect(saved).toMatchObject({ state: "pending", slot: "slot-1", print: actionPrint({ op: "chat.choose", botId: "B1", messageId: "q1", index: 0 }) });
    daemon.deliver();
    expect(new Journal(dir).get(`${device.id}:slot-key-001`)).toMatchObject({ state: "done" });
    expect(daemon.released).toEqual(["slot-1"]);
  });

  it("fails an action whose outbox write failed (nothing went out) and frees its line", async () => {
    const { gateway, device, daemon } = setup();
    daemon.failWrite = true;
    expect(receipt(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "write-k-001" }))).toMatchObject({ state: "failed", error: { code: "unavailable" } });
    daemon.failWrite = false;
    expect(receipt(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 1, key: "write-k-002" }))).toMatchObject({ state: "done" });
    expect(daemon.actions).toHaveLength(1);
  });

  it("on restart applies an outcome the outbox kept but the journal never heard, once", async () => {
    const choose = { op: "chat.choose", botId: "B1", messageId: "q1", index: 0 } as const;
    const { gateway, device, daemon, journal } = setup(undefined, (fake, saved, id) => {
      saved.begin({ k: `${id}:kept-key-001`, op: "chat.choose", botId: "B1", messageId: "q1", print: actionPrint(choose) });
      saved.update(`${id}:kept-key-001`, { slot: "old-1" });
      fake.stored = [record("old-1", choose, { state: "done" })];
    });
    expect(journal.get(`${device.id}:kept-key-001`)).toMatchObject({ state: "done" });
    expect(daemon.released).toEqual(["old-1"]);
    expect(receipt(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "kept-key-001" }))).toMatchObject({ state: "done" });
    daemon.outcome("old-1", { state: "failed", error: { code: "internal", message: "late copy" } });
    expect(journal.get(`${device.id}:kept-key-001`)).toMatchObject({ state: "done" });
    expect(daemon.actions).toEqual([]);
  });

  it("on restart ties entries that never got their slot to the outbox by print, in order; fails only what never reached it", async () => {
    const send = { op: "chat.send", botId: "B1", text: "same words" } as const;
    const { gateway, device, daemon, journal } = setup(undefined, (fake, saved, id) => {
      saved.begin({ k: `${id}:print-k-001`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      saved.begin({ k: `${id}:print-k-002`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      saved.begin({ k: `${id}:print-k-003`, op: "chat.send", botId: "B1", print: actionPrint({ ...send, text: "never stored" }) });
      fake.stored = [record("s-1", send), record("s-2", send)];
    });
    expect(journal.get(`${device.id}:print-k-001`)).toMatchObject({ state: "pending", slot: "s-1" });
    expect(journal.get(`${device.id}:print-k-002`)).toMatchObject({ state: "pending", slot: "s-2" });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "print-k-003" }))).toMatchObject({ state: "failed", error: { code: "unavailable" } });
    daemon.outcome("s-2", { state: "done", replyId: "r-2" });
    daemon.outcome("s-1", { state: "done", replyId: "r-1" });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "print-k-001" }))).toEqual({ key: "print-k-001", state: "done", messageId: "r-1" });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "print-k-002" }))).toEqual({ key: "print-k-002", state: "done", messageId: "r-2" });
    expect(daemon.actions).toEqual([]);
  });

  it("follows a slot botlingd moved, and keeps a decision in flight across a restart locked until its outcome", async () => {
    const choose = { op: "chat.choose", botId: "B1", messageId: "q1", index: 1 } as const;
    const { gateway, device, daemon, journal } = setup(undefined, (fake, saved, id) => {
      saved.begin({ k: `${id}:moved-k-001`, op: "chat.choose", botId: "B1", messageId: "q1", print: actionPrint(choose) });
      saved.update(`${id}:moved-k-001`, { slot: "e1-1" });
      fake.stored = [record("e2-1", choose, null, "e1-1")];
    });
    expect(journal.get(`${device.id}:moved-k-001`)).toMatchObject({ state: "pending", slot: "e2-1" });
    expect(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "moved-k-002" })).toMatchObject({ ok: false, error: { code: "already_answered" } });
    daemon.outcome("e3-1", { state: "done" }, "e2-1");
    expect(receipt(await gateway.call(device.id, "receipt", { key: "moved-k-001" }))).toEqual({ key: "moved-k-001", state: "done" });
    expect(daemon.released).toEqual(["e3-1"]);
    expect(daemon.actions).toEqual([]);
  });

  it("marks an entry whose slot left the outbox with no outcome as an orphan: pending receipt, line decided by its own state", async () => {
    const choose = { op: "chat.choose", botId: "B1", messageId: "q1", index: 0 } as const;
    const { gateway, device, daemon, journal } = setup(undefined, (_fake, saved, id) => {
      saved.begin({ k: `${id}:orphan-k-01`, op: "chat.choose", botId: "B1", messageId: "q1", print: actionPrint(choose) });
      saved.update(`${id}:orphan-k-01`, { slot: "gone-1" });
    });
    expect(journal.get(`${device.id}:orphan-k-01`)).toMatchObject({ state: "pending", orphan: true });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "orphan-k-01" }))).toEqual({ key: "orphan-k-01", state: "pending" });
    // The line is still open on botlingd (the old action never applied): another key may answer it, once.
    expect(receipt(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 1, key: "orphan-k-02" }))).toMatchObject({ state: "done" });
    expect(await gateway.call(device.id, "chat.choose", { botId: "B1", messageId: "q1", index: 0, key: "orphan-k-03" })).toMatchObject({ ok: false, error: { code: "already_answered" } });
    expect(daemon.actions).toHaveLength(1);
  });

  it("never gives a settled entry's slot, or an answered item nobody names, to another entry with the same print", async () => {
    const send = { op: "chat.send", botId: "B1", text: "twice the same" } as const;
    const { gateway, device, daemon, journal } = setup(undefined, (fake, saved, id) => {
      // An earlier send, settled, its item not dropped yet; an item answered for an entry long gone from the journal.
      saved.begin({ k: `${id}:settled-k-01`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      saved.update(`${id}:settled-k-01`, { slot: "s-old" });
      saved.settle(`${id}:settled-k-01`, { state: "done", replyId: "r-old" });
      // The same words again: the agent stopped before this one reached the outbox.
      saved.begin({ k: `${id}:unsent-k-01`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      fake.stored = [record("s-old", send, { state: "done", replyId: "r-old" }), record("s-gone", send, { state: "done", replyId: "r-gone" }, null, 1_000)];
    });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "unsent-k-01" }))).toMatchObject({ state: "failed", error: { code: "unavailable" } });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "settled-k-01" }))).toEqual({ key: "settled-k-01", state: "done", messageId: "r-old" });
    expect(journal.get(`${device.id}:unsent-k-01`)!.slot).toBeUndefined();
    // The settled entry's item goes (the journal has its receipt); the one nobody names stays where it is.
    expect(daemon.released).toEqual(["s-old"]);
  });

  it("releases settled entries' kept items on restart, and never gives an item older than an entry to it by print", async () => {
    const send = { op: "chat.send", botId: "B1", text: "same again" } as const;
    const { gateway, device, daemon, journal } = setup(undefined, (fake, saved, id) => {
      saved.begin({ k: `${id}:done-k-0001`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      saved.update(`${id}:done-k-0001`, { slot: "e1-1" });
      saved.settle(`${id}:done-k-0001`, { state: "done", replyId: "r-1" });
      // Its item moved away twice and is not in the outbox under e1-7 any more.
      saved.begin({ k: `${id}:moved-k-0001`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      saved.update(`${id}:moved-k-0001`, { slot: "e1-7" });
      // The agent stopped before this one reached the outbox.
      saved.begin({ k: `${id}:unsent-k-001`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      fake.stored = [
        // The settled entry's item, moved once, its outcome kept: claimed by that entry, then released.
        record("e2-1", send, { state: "done", replyId: "r-1" }, "e1-1"),
        // Items left from actions the journal dropped long ago (written before every entry here), the same words.
        record("e3-5", send, { state: "done", replyId: "r-stale" }, "e2-5", 1_000),
        record("e3-6", send, null, "e2-6", 1_000),
        record("e1-4", send, null, null, 1_000),
      ];
    });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "done-k-0001" }))).toEqual({ key: "done-k-0001", state: "done", messageId: "r-1" });
    expect(daemon.released).toEqual(["e2-1"]);
    // No stale item is taken for the moved entry: it stays pending (unknown), never done.
    expect(journal.get(`${device.id}:moved-k-0001`)).toMatchObject({ state: "pending", slot: "e1-7", orphan: true });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "moved-k-0001" }))).toEqual({ key: "moved-k-0001", state: "pending" });
    // Only an item written "before" it has its print (a clock that went back, or a dropped entry's): unknown, never
    // "not sent" (its words would go back to the draft and could be sent twice).
    expect(journal.get(`${device.id}:unsent-k-001`)).toMatchObject({ state: "pending", orphan: true });
    expect(receipt(await gateway.call(device.id, "receipt", { key: "unsent-k-001" }))).toEqual({ key: "unsent-k-001", state: "pending" });
    // At run time a stale item's outcome (written before the entry began) is not given to it either.
    daemon.outcome("e3-6", { state: "done", replyId: "r-late" }, "e2-6", actionPrint(send), 1_000);
    expect(journal.get(`${device.id}:moved-k-0001`)).toMatchObject({ state: "pending" });
    expect(daemon.released).toEqual(["e2-1"]);
    expect(daemon.actions).toEqual([]);
  });

  it("follows a slot moved twice: on restart by its print among moved items, at run time by print once its slot is gone", async () => {
    const choose = { op: "chat.choose", botId: "B1", messageId: "q1", index: 0 } as const;
    const send = { op: "chat.send", botId: "B1", text: "moved twice" } as const;
    const { device, daemon, journal } = setup(undefined, (fake, saved, id) => {
      saved.begin({ k: `${id}:twice-k-001`, op: "chat.choose", botId: "B1", messageId: "q1", print: actionPrint(choose) });
      saved.update(`${id}:twice-k-001`, { slot: "e1-1" });
      saved.begin({ k: `${id}:twice-k-002`, op: "chat.send", botId: "B1", print: actionPrint(send) });
      saved.update(`${id}:twice-k-002`, { slot: "e1-2" });
      // e1-1 → e2-1 → e3-1 while the agent was down: only the last move is on the item.
      fake.stored = [record("e3-1", choose, null, "e2-1"), record("e1-2", send)];
      fake.holding = new Set(["e3-1", "e1-2"]);
    });
    expect(journal.get(`${device.id}:twice-k-001`)).toMatchObject({ state: "pending", slot: "e3-1" });
    daemon.outcome("e3-1", { state: "done" });
    expect(journal.get(`${device.id}:twice-k-001`)).toMatchObject({ state: "done" });
    // At run time e1-2 moves to e2-2, then to e3-2 (no event for a move); its outcome names only e2-2.
    daemon.holding = new Set(["e3-2"]);
    daemon.outcome("e3-2", { state: "done", replyId: "r-3" }, "e2-2", actionPrint(send));
    expect(journal.get(`${device.id}:twice-k-002`)).toMatchObject({ state: "done", slot: "e3-2", replyId: "r-3" });
    expect(daemon.released).toEqual(["e3-1", "e3-2"]);
    expect(daemon.actions).toEqual([]);
  });
});

describe("remote v1 charts: render.get", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const DOC = "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><svg id=\"probe\"></svg></body></html>";
  const withCharts = (scope: DeviceScope = { bots: "*", project: null }) => setup(scope, (daemon) => {
    daemon.chats.set("B1", [...daemon.chats.get("B1")!,
      line("r1", `Look\n\n<render id="${A}"/>\n\nDone`, { htmlRenders: [{ id: A, title: "Chart", height: 300 }] }),
      line("p1", "plain")]);
    daemon.chats.set("B2", [line("r2", "theirs", { htmlRenders: [{ id: B, title: "Other" }] })]);
    daemon.renders.set(renderKey("B1", "r1", A), DOC);
    daemon.renders.set(renderKey("B2", "r2", B), DOC);
  });

  it("names a line's charts in chat.read and gives the one a line names, read by that line", async () => {
    const { gateway, device, daemon } = withCharts();
    const lines = (resultOf(await gateway.call(device.id, "chat.read", { botId: "B1" })) as RemoteChat).lines;
    expect(lines.find((l) => l.id === "r1")).toMatchObject({ text: `Look\n\n<render id="${A}"/>\n\nDone`, renders: [{ id: A, title: "Chart", height: 300 }] });
    expect(lines.find((l) => l.id === "p1")!.renders).toBeUndefined();
    expect((resultOf(await gateway.call(device.id, "chat.read", { botId: "B2" })) as RemoteChat).lines[0]!.renders).toEqual([{ id: B, title: "Other", height: null }]);
    expect(resultOf(await gateway.call(device.id, "render.get", { botId: "B1", id: A }))).toEqual({ botId: "B1", id: A, html: DOC } satisfies RemoteRenderDoc);
    expect(daemon.renderReads).toEqual([renderKey("B1", "r1", A)]);
  });

  it("refuses a bot out of scope, an id not in the chat or another bot's, one further back than a read shows, a bad id, extra arguments; reads nothing", async () => {
    const { gateway, device, daemon } = withCharts({ bots: ["B1"], project: null });
    expect(await gateway.call(device.id, "render.get", { botId: "B2", id: B })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await gateway.call(device.id, "render.get", { botId: "B1", id: B })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(await gateway.call(device.id, "render.get", { botId: "B1", id: "c".repeat(64) })).toMatchObject({ ok: false, error: { code: "not_found" } });
    for (const args of [{ botId: "B1", id: "../chat" }, { botId: "B1", id: A.toUpperCase() }, { botId: "B1", id: A.slice(1) }, { botId: "B1" },
      { botId: "B1", id: A, messageId: "r1" }, { botId: "B1", id: A, file: "/etc/passwd" }]) {
      expect(await gateway.call(device.id, "render.get", args), JSON.stringify(args)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
    expect(daemon.renderReads).toEqual([]);
    // Only the lines a read can show (the last 80 that are not dividers): one further back is not given.
    daemon.chats.set("B1", [line("old", "old", { htmlRenders: [{ id: A, title: "Old" }] }), ...Array.from({ length: 80 }, (_, i) => line(`n${i}`, "x"))]);
    daemon.renders.set(renderKey("B1", "old", A), DOC);
    expect(await gateway.call(device.id, "render.get", { botId: "B1", id: A })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(daemon.renderReads).toEqual([]);
    // Named by a line, but botlingd has no snapshot for it (gone, or refused there): not found.
    daemon.chats.set("B1", [line("r9", "x", { htmlRenders: [{ id: A, title: "Gone" }] })]);
    expect(await gateway.call(device.id, "render.get", { botId: "B1", id: A })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(daemon.renderReads).toEqual([renderKey("B1", "r9", A)]);
  });

  it("gives the largest snapshot that fits one frame (JSON-escaped bytes counted) and refuses one byte more as too_large", async () => {
    const { gateway, device, daemon } = withCharts();
    const frameOf = (html: string) => Buffer.byteLength(JSON.stringify({ t: "res", id: "x".repeat(40), ok: true, result: { botId: "B1", id: A, html } }));
    const room = MAX_D_BYTES - 1_024 - frameOf("");
    const ask = async (html: string) => { daemon.renders.set(renderKey("B1", "r1", A), html); return gateway.call(device.id, "render.get", { botId: "B1", id: A }); };
    const fits = await ask("a".repeat(room));
    expect(resultOf(fits)).toMatchObject({ html: "a".repeat(room) });
    expect(frameOf("a".repeat(room))).toBeLessThanOrEqual(MAX_D_BYTES);
    expect(await ask("a".repeat(room + 1))).toMatchObject({ ok: false, error: { code: "too_large" } });
    // A quote takes two bytes once escaped, a 字 three: counted as sent, not as characters.
    expect(resultOf(await ask("\"".repeat(Math.floor(room / 2))))).toMatchObject({ botId: "B1" });
    expect(await ask("\"".repeat(Math.floor(room / 2) + 1))).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(await ask("字".repeat(Math.floor(room / 3) + 1))).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  it("gives nothing to a device revoked before, or while its snapshot was being read", async () => {
    const { dir, gateway, device, daemon } = withCharts();
    const held = gate();
    daemon.renderGate = held.wait;
    const asking = gateway.call(device.id, "render.get", { botId: "B1", id: A });
    await until(() => daemon.gatedRenders === 1, { what: "the snapshot read waiting" });
    new DeviceStore(dir).revoke(device.id);
    held.open();
    const answer = await asking;
    expect(answer).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(JSON.stringify(answer)).not.toContain("probe");
    daemon.renderGate = null;
    expect(await gateway.call(device.id, "render.get", { botId: "B1", id: A })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.renderReads).toHaveLength(1);
  });
});

describe("remote v1 reading ahead (`chat.read` with `peek`)", () => {
  const plain = { bots: "*" as const, project: null };

  it("reads a chat in scope without following it, and says so on the bot list", async () => {
    const { gateway, daemon, device } = setup(plain);
    daemon.bots_ = [fakeBot("B1", "alpha")];
    daemon.chats.set("B1", [line("m1", "hi")]);
    expect(resultOf(await gateway.call(device.id, "bots.list", {}))).toMatchObject({ peek: true });
    const read = resultOf(await gateway.call(device.id, "chat.read", { botId: "B1", limit: 15, peek: true })) as RemoteChat;
    expect(read.lines.map((line) => line.id)).toEqual(["m1"]);
    expect(daemon.peeked).toEqual(["B1"]);
    expect(daemon.followed).toEqual([]);
    expect(daemon.actions).toEqual([]);
    expect(daemon.marked).toEqual([]);
  });

  it("gives nothing to a device revoked while the chat was being read ahead", async () => {
    const { gateway, daemon, device, devices } = setup(plain);
    daemon.bots_ = [fakeBot("B1", "alpha")];
    daemon.chats.set("B1", [line("m1", "hi")]);
    const peek = daemon.peek.bind(daemon);
    // Past every check before the read: only the one after it can refuse.
    daemon.peek = async (botId) => { const chat = await peek(botId); devices.revoke(device.id); return chat; };
    expect(await gateway.call(device.id, "chat.read", { botId: "B1", peek: true })).toMatchObject({ ok: false, error: { code: "revoked" } });
    expect(daemon.peeked).toEqual(["B1"]);
  });

  it("refuses a bot out of scope, a device revoked during the read, and a port that cannot read ahead", async () => {
    const scoped = setup({ bots: ["B1"], project: null });
    scoped.daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta")];
    expect(await scoped.gateway.call(scoped.device.id, "chat.read", { botId: "B2", peek: true })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(scoped.daemon.peeked).toEqual([]);

    const gone = setup(plain);
    gone.daemon.bots_ = [fakeBot("B1", "alpha")];
    let open = (): void => undefined;
    gone.daemon.readGate = new Promise<void>((resolve) => { open = resolve; });
    const call = gone.gateway.call(gone.device.id, "chat.read", { botId: "B1", peek: true });
    await until(() => gone.daemon.gatedReads > 0);
    gone.devices.revoke(gone.device.id);
    open();
    expect(await call).toMatchObject({ ok: false, error: { code: "revoked" } });

    const old = setup(plain);
    old.daemon.bots_ = [fakeBot("B1", "alpha")];
    (old.daemon as { peek?: unknown }).peek = undefined;
    expect(resultOf(await old.gateway.call(old.device.id, "bots.list", {}))).not.toHaveProperty("peek");
    expect(await old.gateway.call(old.device.id, "chat.read", { botId: "B1", peek: true })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(old.daemon.followed).toEqual([]);
  });
});
