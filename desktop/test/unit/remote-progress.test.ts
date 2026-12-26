// A running worker's progress on the phone (src/remote/progress.ts, docs/remote-v1.md): `waits.view`'s numbers in
// `chat.read`, only a worker's id, label and numbers, only for a bot in the device's scope, and none when it cannot be read.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WaitRow } from "../../src/contract/waits";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { PROGRESS_RECENT_MS, PROGRESS_REST_MS, PROGRESS_TTL_MS, PROGRESS_WAIT_MS, progressOf } from "../../src/remote/progress";
import { fitBotList, remoteBot } from "../../src/remote/list-views";
import type { RemoteBotList, RemoteChat, RemoteWorker } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";

const worker = (id: string, status = "running") => ({ id, title: id, status, head: "claude", startedAt: 1, endedAt: null, unsettledAt: null, settled: false, prompt: "" });
const wait = (id: string, over: Partial<WaitRow> = {}): WaitRow => ({ id, kind: "worker", name: id, real: false, startedAt: 1, on: { type: "working", text: "Run /secret/step" },
  command: "cat /secret/count", line: "/secret/output", said: "/secret/words", ...over });

function setup(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-progress-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha", { subagentRows: [worker("w1"), worker("w2"), worker("done", "completed")] as never }), fakeBot("B2", "beta")];
  daemon.chats.set("B1", [line("m1", "hi")]);
  const reads: string[] = [];
  const rows = { now: [
    wait("w1", { label: "cases", progress: { current: 1, total: 146, percent: 100 / 146 } }),
    wait("w2"),
    wait("done", { progress: { percent: 90 } }),
    wait("stranger", { progress: { percent: 10 } }),
    wait("task:t", { kind: "command", progress: { percent: 10 } }),
  ] };
  const port = Object.assign(daemon, { waitRows: async (botId: string) => { reads.push(botId); return rows.now; } });
  const clock = { now: 1_000_000 };
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon: port, now: () => clock.now });
  const read = (args: Record<string, unknown> = {}) => gateway.call(device.id, "chat.read", { botId: "B1", ...args });
  return { dir, devices, device, daemon: port, gateway, reads, rows, clock, read };
}

const chatOf = (answer: CallResult): RemoteChat => {
  expect(answer).toMatchObject({ ok: true });
  return (answer as { result: RemoteChat }).result;
};

describe("remote v1 workers' progress", () => {
  it("gives only the running workers' numbers and label, never a command, a path or output", async () => {
    const { read, reads } = setup();
    const got = chatOf(await read());
    expect(got.progress).toEqual([{ id: "w1", percent: 100 / 146, current: 1, total: 146, label: "cases" }]);
    expect(JSON.stringify(got)).not.toContain("secret");
    expect(reads).toEqual(["B1"]);
  });

  it("lists a worker waiting for its job apart from the finished ones, with its wait's numbers, and keeps it past the 30", async () => {
    const { read, daemon, rows, gateway, device } = setup();
    const held = { ...worker("h1", "completed"), wait: { label: "remote job", until: 2, lastCheck: null } };
    const finished = Array.from({ length: 40 }, (_, i) => worker(`f${i}`, "completed"));
    daemon.bots_ = [fakeBot("B1", "alpha", { subagentRows: [held, ...finished] as never })];
    rows.now = [wait("h1", { real: true, on: { type: "check", text: "remote job" }, progress: { percent: 25, current: 1, total: 4 } })];
    expect(chatOf(await read()).progress).toEqual([{ id: "h1", percent: 25, current: 1, total: 4, label: "remote job" }]);
    const list = await gateway.call(device.id, "bots.list", {});
    const workers = (list as { result: RemoteBotList }).result.bots[0]!.workers;
    expect(workers).toHaveLength(30);
    expect(workers[0]).toMatchObject({ id: "h1", status: "completed", held: "remote job" });
    expect(workers.filter((item) => item.held !== undefined)).toHaveLength(1);
  });

  it("drops finished workers from a list too long for one frame before one that waits", () => {
    const row = (id: string, over: Partial<RemoteWorker>): RemoteWorker => ({ id, title: "工".repeat(200), status: "completed", startedAt: 1, endedAt: 2, waiting: null, engine: "claude", step: null, ...over });
    const bots = Array.from({ length: 60 }, (_, b) => ({ ...remoteBot(fakeBot(`B${b}`, "x"), null, null, new Map()),
      workers: [row("h", { held: "job" }), ...Array.from({ length: 29 }, (_, i) => row(`f${i}`, {}))] }));
    const fitted = fitBotList({ hostId: "H1", rev: 1, bots, waiting: [] });
    expect(fitted.bots.every((bot) => bot.workers[0]!.id === "h")).toBe(true);
    expect(fitted.bots[0]!.workers.length).toBeLessThan(30);
  });

  it("reads once within its time, then again", async () => {
    const { read, reads, rows, clock } = setup();
    await read();
    rows.now = [wait("w1", { progress: { percent: 140 } })];
    expect(chatOf(await read()).progress![0]!.current).toBe(1);
    clock.now += PROGRESS_TTL_MS;
    expect(chatOf(await read()).progress).toEqual([{ id: "w1", percent: 100 }]);
    expect(reads).toHaveLength(2);
  });

  it("reads nothing for a read ahead or a bot with no worker running", async () => {
    const { read, reads } = setup();
    expect(chatOf(await read({ peek: true })).progress).toBeUndefined();
    expect(chatOf(await read({ botId: "B2" })).progress).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it("keeps the chat as it was when the read fails or gives nothing, and asks again only a minute after a failure", async () => {
    const { read, daemon, rows, reads, clock } = setup();
    const good = daemon.waitRows;
    daemon.waitRows = async () => { throw new Error("unknown command"); };
    const failed = chatOf(await read());
    expect(failed.progress).toBeUndefined();
    expect(failed.lines).toHaveLength(1);
    daemon.waitRows = good;
    clock.now += PROGRESS_REST_MS - 1;
    expect(chatOf(await read()).progress).toBeUndefined();
    expect(reads).toEqual([]);
    clock.now += 1;
    expect(chatOf(await read()).progress).toHaveLength(1);
    rows.now = [];
    clock.now += PROGRESS_TTL_MS;
    expect("progress" in chatOf(await read())).toBe(false);
  });

  it("does not hold a chat for a late read: it goes with the recent numbers or none, and the late answer serves the next", async () => {
    const { read, daemon, rows, clock } = setup();
    const good = daemon.waitRows;
    let asked = 0;
    let release = gate();
    daemon.waitRows = async (botId) => { asked++; await release.wait; return good(botId); };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const within = async (answer: Promise<CallResult>) => {
        let got: CallResult | undefined;
        void answer.then((value) => { got = value; });
        await vi.advanceTimersByTimeAsync(PROGRESS_WAIT_MS);
        return chatOf(got!);
      };
      const first = await within(read());
      expect(first.lines).toHaveLength(1);
      expect(first.progress).toBeUndefined();
      // Still out: not asked again, and not waited for again.
      let again: CallResult | undefined;
      void read().then((value) => { again = value; });
      await vi.advanceTimersByTimeAsync(0);
      expect(chatOf(again!).progress).toBeUndefined();
      expect(asked).toBe(1);
      release.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(chatOf(await read()).progress![0]!.current).toBe(1);
      expect(asked).toBe(1);
      // The next one is late too: the numbers held are said while they are recent, and not after.
      release = gate();
      clock.now += PROGRESS_TTL_MS;
      rows.now = [];
      expect((await within(read())).progress![0]!.current).toBe(1);
      clock.now += PROGRESS_RECENT_MS;
      const old = read();
      await vi.advanceTimersByTimeAsync(0);
      expect(chatOf(await old).progress).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves out numbers that are not numbers, and bounds the label", () => {
    const rows = (progress: unknown, over: Partial<WaitRow> = {}) => progressOf([wait("w1", { progress: progress as WaitRow["progress"], ...over })], new Set(["w1"]));
    for (const percent of [Number.NaN, Number.POSITIVE_INFINITY, -1, "40", undefined]) expect(rows({ percent })).toEqual([]);
    for (const current of [Number.NaN, -1, "1"]) expect(rows({ percent: 5, current, total: 4 })).toEqual([{ id: "w1", percent: 5 }]);
    expect(rows({ percent: 0, current: 0, total: 0 })).toEqual([{ id: "w1", percent: 0 }]);
    expect(rows({ percent: 5, current: 1, total: Number.POSITIVE_INFINITY })).toEqual([{ id: "w1", percent: 5 }]);
    expect(rows({ percent: 5 }, { label: "x".repeat(200) })[0]!.label).toBe("x".repeat(80));
  });

  it("says a wait's label on one bounded line, and never of a running worker", () => {
    const wait_ = (label: string) => ({ label, until: 2, lastCheck: null });
    const bot = fakeBot("B1", "alpha", { subagentRows: [{ ...worker("h", "completed"), wait: wait_(`two\nlines ${"y".repeat(200)}`) }, { ...worker("r"), wait: wait_("job") }] as never });
    const [held, running] = remoteBot(bot, null, null, new Map()).workers;
    expect(held!.held).toBe(`two lines ${"y".repeat(70)}`);
    expect(running!.held).toBeUndefined();
  });

  it("gives nothing to a device whose scope was narrowed while the chat was read", async () => {
    const { read, daemon, dir } = setup();
    const waits = daemon.waitRows;
    daemon.waitRows = async (botId) => {
      const file = join(dir, "devices.json");
      const data = JSON.parse(readFileSync(file, "utf8")) as { devices: Array<{ bots: unknown }> };
      data.devices[0]!.bots = ["B2"];
      writeFileSync(file, JSON.stringify(data));
      return waits(botId);
    };
    expect(await read()).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("gives nothing outside the device's scope, or to one revoked while it was read", async () => {
    const scoped = setup({ bots: ["B2"], project: null });
    expect(await scoped.read()).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(scoped.reads).toEqual([]);
    const gone = setup();
    const rowsOf = gone.daemon.waitRows;
    gone.daemon.waitRows = async (botId) => { const out = await rowsOf(botId); gone.devices.revoke(gone.device.id); return out; };
    expect(await gone.read()).toMatchObject({ ok: false, error: { code: "revoked" } });
  });
});
