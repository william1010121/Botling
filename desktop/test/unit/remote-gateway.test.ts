// Remote v1's gateway (src/remote/gateway.ts, docs/remote-v1.md) over a scripted botlingd: only the whitelisted
// operations; approvals and multi-choice questions are never answerable remotely; a decision takes effect once whatever
// the keys or tabs; a device revoked at the last moment sends nothing; scopes isolate bots and projects; a restarted
// agent keeps its receipts and never dispatches again; answers are paged to fit one relay frame.
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { MAX_D_BYTES, MAX_LINE_CHARS, type ActionReceipt, type RemoteChat } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, line } from "../remote-fakes";

function setup(scope: DeviceScope = { bots: "*", project: null }) {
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
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal, daemon });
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
    for (const op of ["turn.stop", "component.approve", "settings.set", "cmd", "req", "shell.done", "admin", "files.add", "plugins.secret", "chat.ignoreQuestion"]) {
      expect(await gateway.call(device.id, op, {}), op).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
    expect(await gateway.call(device.id, "chat.send", { botId: "B1", text: "hi" })).toMatchObject({ ok: false, error: { code: "bad_request" } }); // no key
    expect(daemon.actions).toEqual([]);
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
    expect(journal.get(`${device.id}:late-key-001`)).toBeNull();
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
    daemon.release();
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
});
