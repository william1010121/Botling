// `work.read` (src/remote/worklog.ts, docs/remote-v1.md) over a scripted botlingd: the steps of a reply or of one of a
// bot's own workers, never what went into a tool or came out of it; only a bot in the device's scope, checked again
// after the reads; a page at a time, each within one frame.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StepView } from "../../src/contract";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { fitsOneFrame, type RemoteChat, type RemoteWork } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";
import { until } from "../helpers";

const step = (id: string, over: Partial<StepView> = {}): StepView => ({ id, kind: "tool", tool: "Bash", title: `Run ${id}`, detail: "SECRET-IN", output: "SECRET-OUT", failed: false, done: true, ...over });
const many = (n: number, over: Partial<StepView> = {}) => Array.from({ length: n }, (_, i) => step(`s${i}`, over));
const worker = (steps: StepView[]) => ({ status: "completed" as const, prompt: "the task", result: "the report", steps });
const row = (id: string) => ({ id, title: id, status: "running", head: "claude", startedAt: 1, endedAt: null, unsettledAt: null, settled: false, prompt: "" });

function setup(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-work-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha", { subagentRows: [row("w1")] as never }), fakeBot("B2", "beta", { subagentRows: [row("w2")] as never })];
  daemon.chats.set("B1", [line("r1", "done", { steps: [step("t", { kind: "text", title: "words" }), step("a"), step("b", { failed: true }), step("w1", { kind: "subagent", status: "running" }), step("other", { kind: "subagent" })] })]);
  daemon.chats.set("B2", [line("r2", "theirs", { steps: [step("z")] })]);
  daemon.workers_.set("B1/w1", worker([step("x"), step("q", { queued: true })]));
  daemon.workers_.set("B1/w2", worker([step("foreign")]));
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
  const call = (args: Record<string, unknown>) => gateway.call(device.id, "work.read", args);
  return { devices, device, daemon, gateway, call };
}

function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  return (answer as { result: T }).result;
}
const code = (answer: CallResult) => answer.ok ? "ok" : answer.error.code;

describe("remote v1 work.read", () => {
  it("gives a reply's steps without what went in or out, and marks only the bot's own workers as openable", async () => {
    const { call, gateway, device } = setup();
    const got = resultOf<RemoteWork>(await call({ botId: "B1", messageId: "r1" }));
    expect(got).toEqual({ botId: "B1", more: false, running: false, steps: [
      { id: "t", kind: "text", title: "words", state: "done" }, { id: "a", kind: "tool", title: "Run a", state: "done" },
      { id: "b", kind: "tool", title: "Run b", state: "failed" }, { id: "w1", kind: "subagent", title: "Run w1", state: "running", worker: true },
      { id: "other", kind: "subagent", title: "Run other", state: "done" }] });
    expect(JSON.stringify(got)).not.toContain("SECRET");
    const chat = resultOf<RemoteChat>(await gateway.call(device.id, "chat.read", { botId: "B1" }));
    expect(chat.lines[0]!.work).toBe(4);
  });

  it("gives the running reply its live steps", async () => {
    const { call, daemon } = setup();
    daemon.running_.set("B1", { turnId: "T", messageId: "r1" });
    const chat = daemon.chat.bind(daemon);
    daemon.chat = async (botId) => ({ ...await chat(botId), live: [step("now", { done: false })] });
    expect(resultOf<RemoteWork>(await call({ botId: "B1", messageId: "r1" }))).toMatchObject({ running: true, steps: [{ id: "now", state: "running" }] });
  });

  it("gives a worker's steps, task and report, leaving out words still queued for it", async () => {
    const { call } = setup();
    expect(resultOf<RemoteWork>(await call({ botId: "B1", workerId: "w1" }))).toEqual({ botId: "B1", more: false, running: false, task: "the task", report: "the report",
      steps: [{ id: "x", kind: "tool", title: "Run x", state: "done" }] });
  });

  it("pages back from the newest, every step once, the report with the newest page only, each page one frame", async () => {
    const { call, daemon } = setup();
    daemon.workers_.set("B1/w1", worker(many(100)));
    let got = resultOf<RemoteWork>(await call({ botId: "B1", workerId: "w1" }));
    let ids = got.steps.map((item) => item.id);
    expect([ids.length, ids[0], got.more]).toEqual([40, "s60", true]);
    while (got.more) {
      got = resultOf<RemoteWork>(await call({ botId: "B1", workerId: "w1", step: ids[0] }));
      expect(got.report).toBeUndefined();
      ids = [...got.steps.map((item) => item.id), ...ids];
    }
    expect(ids).toEqual(many(100).map((item) => item.id));
    expect(code(await call({ botId: "B1", workerId: "w1", step: "gone" }))).toBe("not_found");
    daemon.workers_.set("B1/w1", worker(many(40, { kind: "text", title: "長".repeat(2_000) })));
    const big = resultOf<RemoteWork>(await call({ botId: "B1", workerId: "w1" }));
    expect(fitsOneFrame(big)).toBe(true);
    expect([big.more, big.steps.at(-1)!.id]).toEqual([true, "s39"]);
    expect(big.steps.length).toBeLessThan(40);
  });

  it("refuses a bot out of scope, another bot's line or worker (reading nothing of it) and bad arguments", async () => {
    const { call, daemon } = setup({ bots: ["B1"], project: null });
    expect(code(await call({ botId: "B2", messageId: "r2" }))).toBe("not_found");
    expect(code(await call({ botId: "B2", workerId: "w2" }))).toBe("not_found");
    expect(code(await call({ botId: "B1", messageId: "r2" }))).toBe("not_found");
    expect(code(await call({ botId: "B1", workerId: "w2" }))).toBe("not_found");
    expect(daemon.workerReads).toEqual([]);
    for (const args of [{ botId: "B1" }, { botId: "B1", messageId: "r1", workerId: "w1" }, { botId: "B1", workerId: "w1", output: true }]) {
      expect(code(await call(args)), JSON.stringify(args)).toBe("bad_request");
    }
  });

  it("finds an older line's steps only when told the line after it", async () => {
    const { call, daemon } = setup();
    daemon.chats.set("B1", [line("old", "x", { steps: [step("a")] }), ...Array.from({ length: 80 }, (_, i) => line(`n${i}`, "words"))]);
    expect(code(await call({ botId: "B1", messageId: "old" }))).toBe("not_found");
    expect(resultOf<RemoteWork>(await call({ botId: "B1", messageId: "old", before: "n0" })).steps).toHaveLength(1);
  });

  it("gives nothing to a device revoked, or a bot gone from its scope, while the steps were read", async () => {
    for (const change of ["revoked", "scope"] as const) {
      const { call, daemon, devices, device } = setup();
      const held = gate();
      daemon.readGate = null;
      daemon.worker = async (botId, workerId) => { daemon.workerReads.push(`${botId}/${workerId}`); await held.wait; return worker([step("x")]); };
      const answer = call({ botId: "B1", workerId: "w1" });
      await until(async () => (daemon.workerReads.length ? true : null), { what: "the worker asked" });
      if (change === "revoked") devices.revoke(device.id);
      else { const record = devices.current(device.id)!; devices.current = () => ({ ...record, bots: ["B2"], project: null }); }
      held.open();
      const got = await answer;
      expect(code(got), change).toBe(change === "revoked" ? "revoked" : "not_found");
      expect(JSON.stringify(got)).not.toContain("Run x");
    }
  });
});
