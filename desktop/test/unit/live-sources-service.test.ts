// The live sources service (core/live-sources/service.ts): when a source is read. Fake timers and a fake read; the
// approval gate also through the real read path with a fake `ssh`. Each guard has a test that fails when it is removed:
// polling stops with the last view (unwatch, or a lease not renewed), one poll per source, the 5 s cadence and the
// backoff, and no remote read of a host the user did not allow (checked again after the agent lookup, CS-02).
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveApprovalCommand, type LiveSource } from "../../src/contract/live-source";
import { BACKOFF_MS, LEASE_MS, LiveSources, POLL_MS } from "../../src/core/live-sources/service";
import { tempDir } from "../helpers";

const LOG = "ssh:howard-32:~/runs/3537/train.log";
const LOCAL = "runs/a.log";

type Read = { source: LiveSource; folder: string; allowed: () => boolean };
function setup(options: { approved?: boolean; fail?: () => boolean; bot?: boolean } = {}) {
  const reads: Read[] = [];
  const state = { approved: options.approved ?? true, bot: options.bot ?? true, text: "step 5/10\n" };
  const approvalsAsked: string[] = [];
  const live = new LiveSources({
    approval: (botId, command) => { approvalsAsked.push(command); return state.bot ? { folder: "/proj", approved: state.approved } : null; },
    folder: () => (state.bot ? "/proj" : null),
    read: async (source, folder, allowed) => {
      reads.push({ source, folder, allowed });
      if (options.fail?.()) throw new Error("ssh howard-32 failed (exit 255): nope\nsecond");
      return state.text;
    },
  });
  return { live, reads, state, approvalsAsked };
}

/** Lets the fake read's promise settle (microtasks only, no time passes). */
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("when a source is read", () => {
  it("reads at once on the first watch, then every 5 s while the view renews", async () => {
    const { live, reads } = setup();
    const [first] = live.watch("p", "v1", "bot", [LOG]);
    expect(first!.status).toBe("waiting");
    expect(reads).toHaveLength(1);
    await settle();
    expect(live.watch("p", "v1", "bot", [LOG])[0]).toMatchObject({ status: "ok", progress: { kind: "steps", current: 5, total: 10 }, error: null });
    expect(reads).toHaveLength(1); // a renewal is not a read
    await vi.advanceTimersByTimeAsync(POLL_MS - 1);
    expect(reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveLength(2);
    live.watch("p", "v1", "bot", [LOG]);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(reads).toHaveLength(3);
    expect(reads[0]).toMatchObject({ source: { kind: "ssh", host: "howard-32", path: "~/runs/3537/train.log" }, folder: "/proj" });
  });

  it("shares one poll among the views that watch the same source", async () => {
    const { live, reads } = setup();
    live.watch("p", "v1", "bot", [LOG]);
    live.watch("p", "v2", "bot", [LOG]);
    live.watch("other", "v1", "bot", [LOG]);
    await settle();
    expect(reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(reads).toHaveLength(2);
    // Another bot's source is its own poll (its approval and folder are that bot's).
    live.watch("p", "v1", "bot2", [LOG]);
    expect(reads).toHaveLength(3);
  });

  it("stops as soon as the last view unwatches, and keeps going while another still watches", async () => {
    const { live, reads } = setup();
    live.watch("p", "v1", "bot", [LOG]);
    live.watch("p", "v2", "bot", [LOG]);
    await settle();
    live.unwatch("p", "v1");
    expect(live.polling("bot", LOG)).toBe(true);
    live.unwatch("p", "v2");
    expect(live.polling("bot", LOG)).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);
    expect(reads).toHaveLength(1);
  });

  it("an unwatch names its plugin: another plugin's view of the same id does not end this one's watch", async () => {
    const { live } = setup();
    live.watch("p", "v1", "bot", [LOG]);
    await settle();
    live.unwatch("other", "v1");
    expect(live.polling("bot", LOG)).toBe(true);
  });

  it("stops when a view stops renewing (a lease of 15 s), without an unwatch", async () => {
    const { live, reads } = setup();
    live.watch("p", "v1", "bot", [LOG]);
    await settle();
    // Reads at 0, 5 and 10 s; the tick at 15 s finds the lease run out and reads nothing.
    await vi.advanceTimersByTimeAsync(LEASE_MS - 1);
    expect(reads).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toHaveLength(3);
    expect(live.polling("bot", LOG)).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);
    expect(reads).toHaveLength(3);
  });

  it("a read that ends after the lease ran out schedules nothing", async () => {
    let finish!: (text: string) => void;
    let count = 0;
    const live = new LiveSources({
      approval: () => ({ folder: "/proj", approved: true }),
      folder: () => "/proj",
      read: () => { count += 1; return new Promise<string>((resolve) => { finish = resolve; }); },
    });
    live.watch("p", "v1", "bot", [LOG]);
    await vi.advanceTimersByTimeAsync(LEASE_MS + 1);
    expect(live.polling("bot", LOG)).toBe(true); // the read is still under way
    finish("step 9/10\n");
    await settle();
    expect(live.polling("bot", LOG)).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * POLL_MS);
    expect(count).toBe(1);
  });

  it("a new watch set lets go of what the view no longer shows", async () => {
    const { live } = setup();
    live.watch("p", "v1", "bot", [LOG, LOCAL]);
    await settle();
    live.watch("p", "v1", "bot", [LOCAL]);
    expect(live.polling("bot", LOG)).toBe(false);
    expect(live.polling("bot", LOCAL)).toBe(true);
    live.watch("p", "v1", "bot", []);
    expect(live.polling("bot", LOCAL)).toBe(false);
  });

  it("shown again after it stopped: starts from the last reading and reads at once", async () => {
    const { live, reads, state } = setup();
    live.watch("p", "v1", "bot", [LOG]);
    await settle();
    live.unwatch("p", "v1");
    state.text = "step 9/10\n";
    expect(live.watch("p", "v2", "bot", [LOG])[0]).toMatchObject({ status: "ok", progress: { current: 5 } });
    expect(reads).toHaveLength(2);
    await settle();
    expect(live.watch("p", "v2", "bot", [LOG])[0]!.progress!.current).toBe(9);
  });

  it("backs off after failures (10, 20, 60, 60 s), keeps the last good progress, and goes back to 5 s after a success", async () => {
    let failing = false;
    const { live, reads } = setup({ fail: () => failing });
    const renew = () => live.watch("p", "v1", "bot", [LOG]);
    renew();
    await settle();
    failing = true;
    const gaps: number[] = [];
    let last = reads.length, waited = 0;
    while (gaps.length < 5) {
      await vi.advanceTimersByTimeAsync(1_000);
      waited += 1_000;
      if (waited % 5_000 === 0) renew();
      if (reads.length > last) { gaps.push(waited); waited = 0; last = reads.length; }
    }
    expect(gaps).toEqual([POLL_MS, BACKOFF_MS[1], BACKOFF_MS[2], BACKOFF_MS[3], BACKOFF_MS[3]]);
    expect(renew()[0]).toMatchObject({ status: "error", error: "ssh howard-32 failed (exit 255): nope second", progress: { current: 5 } });
    failing = false;
    for (let i = 0; i < BACKOFF_MS[3] / 5_000; i++) { await vi.advanceTimersByTimeAsync(5_000); renew(); }
    expect(renew()[0]!.status).toBe("ok");
    const at = reads.length;
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(reads.length).toBe(at + 1);
  });

  it("a renewal does not cut a backoff short", async () => {
    const { live, reads } = setup({ fail: () => true });
    live.watch("p", "v1", "bot", [LOG]);
    await settle();
    for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(2_000); live.watch("p", "v1", "bot", [LOG]); }
    expect(reads).toHaveLength(1);
  });
});

describe("the host approval gate", () => {
  it("reads nothing on a host the user has not allowed, and says what to ask", async () => {
    const { live, reads, approvalsAsked } = setup({ approved: false });
    expect(live.watch("p", "v1", "bot", [LOG])[0]).toEqual({
      source: LOG, status: "approve", progress: null, error: null, readAt: null,
      approval: { host: "howard-32", command: liveApprovalCommand("howard-32"), folder: "/proj" }, tail: [],
    });
    await vi.advanceTimersByTimeAsync(5 * POLL_MS);
    expect(reads).toHaveLength(0);
    expect(approvalsAsked.every((command) => command === liveApprovalCommand("howard-32"))).toBe(true);
  });

  it("reads at the next watch once the user allowed it", async () => {
    const { live, reads, state } = setup({ approved: false });
    live.watch("p", "v1", "bot", [LOG]);
    state.approved = true;
    live.watch("p", "v1", "bot", [LOG]);
    expect(reads).toHaveLength(1);
    await settle();
    expect(live.watch("p", "v1", "bot", [LOG])[0]!.status).toBe("ok");
  });

  it("hands the read an `allowed` that asks the approval again and the lease", async () => {
    const { live, reads, state } = setup();
    live.watch("p", "v1", "bot", [LOG]);
    expect(reads[0]!.allowed()).toBe(true);
    state.approved = false;
    expect(reads[0]!.allowed()).toBe(false);
    state.approved = true;
    live.unwatch("p", "v1");
    await vi.advanceTimersByTimeAsync(LEASE_MS + 1);
    expect(reads[0]!.allowed()).toBe(false);
  });

  it("a local file asks no approval; an unknown bot reads nothing", async () => {
    const { live, reads, approvalsAsked } = setup({ approved: false });
    live.watch("p", "v1", "bot", [LOCAL]);
    expect(reads).toHaveLength(1);
    expect(approvalsAsked).toHaveLength(0);
    const none = setup({ bot: false });
    expect(none.live.watch("p", "v1", "bot", [LOG, LOCAL]).map((reading) => [reading.status, reading.error])).toEqual([["error", "No such bot."], ["error", "No such bot."]]);
    expect(none.reads).toHaveLength(0);
  });

  it("through the real read path: approval taken away during the agent lookup spawns no ssh (CS-02)", async () => {
    vi.useRealTimers();
    const dir = tempDir("live-gate");
    const marker = join(dir, "ran");
    const ssh = join(dir, "ssh");
    writeFileSync(ssh, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho "step 1/2"\n`, { mode: 0o755 });
    let approved = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const live = new LiveSources({
      approval: () => ({ folder: dir, approved }),
      folder: () => dir,
      ssh: { program: ssh, env: async () => { await gate; return { PATH: process.env.PATH }; } },
    });
    live.watch("p", "v1", "bot", [LOG]);
    approved = false;
    release();
    await vi.waitFor(() => expect(live.watch("p", "v1", "bot", [LOG])[0]!.status).not.toBe("waiting"));
    expect(live.watch("p", "v1", "bot", [LOG])[0]).toMatchObject({ status: "error", error: "Reading over ssh howard-32 is not allowed now." });
    expect(existsSync(marker)).toBe(false);
    live.dispose();
    // Allowed all along: the same path runs the fake ssh and reads its output.
    const ok = new LiveSources({ approval: () => ({ folder: dir, approved: true }), folder: () => dir, ssh: { program: ssh, env: async () => ({ PATH: process.env.PATH }) } });
    ok.watch("p", "v1", "bot", [LOG]);
    await vi.waitFor(() => expect(ok.watch("p", "v1", "bot", [LOG])[0]!.status).toBe("ok"));
    expect(existsSync(marker)).toBe(true);
    ok.dispose();
  });
});

describe("limits and bad input", () => {
  it("answers an error for a bad source and polls nothing for it", () => {
    const { live, reads } = setup();
    const [bad] = live.watch("p", "v1", "bot", ["ssh:-oProxyCommand=x:/a"]);
    expect(bad).toMatchObject({ status: "error", source: "ssh:-oProxyCommand=x:/a" });
    expect(reads).toHaveLength(0);
    expect(live.polling("bot", "ssh:-oProxyCommand=x:/a")).toBe(false);
  });

  it("refuses more than 20 sources for one view, and anything after dispose", () => {
    const { live } = setup();
    expect(() => live.watch("p", "v1", "bot", Array.from({ length: 21 }, (_, i) => `f${i}.log`))).toThrow("at most 20");
    live.watch("p", "v1", "bot", [LOG]);
    live.dispose();
    expect(live.polling("bot", LOG)).toBe(false);
    expect(() => live.watch("p", "v1", "bot", [LOG])).toThrow("stopped");
  });
});
