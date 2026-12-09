import { describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { archiveMonth } from "../../src/core/briefing";
import { Core } from "../../src/core/server";
import type { Bot } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { tempDir } from "../helpers";
import { botInternals } from "../helpers/typed-fakes";

const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const FLUX = "6AC64E3A-C7D7-4000-8000-000000000001";

function folders() {
  const dir = tempDir("at-call-followup");
  const folder = tempDir("at-call-followup-botling");
  const fluxFolder = tempDir("at-call-followup-flux");
  for (const f of [folder, fluxFolder]) mkdirSync(join(f, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: BOTLING, name: "botling", folder, avatar: "triangle" });
  saveProjectRow(dir, { id: FLUX, name: "flux-k8s", folder: fluxFolder, avatar: "cloud" });
  return { dir, folder };
}

function fixture(paths = folders()) {
  const { dir, folder } = paths;
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  const bots: Map<string, Bot> = core.bots;
  const conversations = core.conversations;
  const caller = bots.get(BOTLING)!, flux = bots.get(FLUX)!;
  const woken: string[] = [];
  vi.spyOn(caller, "appMessage").mockImplementation((text: string) => { woken.push(text); return "m"; });
  vi.spyOn(caller, "appNotice").mockImplementation(() => "n");
  // flux-k8s's turns are begun for real; only handing them to an agent is left out.
  vi.spyOn(flux, "deliver").mockImplementation(async () => {});
  return { core, conversations, caller, flux, woken, folder, paths };
}

/** flux-k8s's turn now ends with `text` as its reply. */
async function answer(flux: Bot, text: string, origin?: string) {
  await vi.waitFor(() => expect(flux.turn?.open && (!origin || flux.turn.origin === origin)).toBe(true));
  const turn = flux.turn!;
  turn.reply.text = text;
  flux.finishTurn(turn, "done");
}

const ASK = "@flux-k8s 中繼站的映像檔準備好了，請幫忙部署到 `relay.driseam.com`。部署好之後，請回傳網址和 `/healthz` 的結果給我。";
const fromFlux = (caller: Bot) => caller.lines().filter((line) => line.sourceID === FLUX).map((line) => line.text);

type Fixture = ReturnType<typeof fixture>;
const start = (h: Fixture, id: string, type = "claude-worker", background = true) =>
  h.flux.onWorkerOutput({ kind: "subagentStarted", id, description: id, type, prompt: "Deploy.", background });
const report = (h: Fixture, id = "W1") => botInternals(h.flux).workerReport("finished", id);
const route = (h: Fixture, id = "W1") => h.flux.workers.callInWork.relay(id, "report");

async function delegate(h: Fixture, words = "started") {
  h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
  await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
  start(h, "W1");
  await answer(h.flux, words);
  // The call-in has completed its asynchronous postGuestReply and released the caller.
  await new Promise<void>((resolve) => h.conversations.enqueue(h.caller.id, async () => resolve()));
}

async function withFixture(run: (h: Fixture) => Promise<void>) {
  const h = fixture();
  try { await run(h); }
  finally { await h.core.shutdown(); vi.restoreAllMocks(); }
}

describe("a bot called in with @ that starts a worker reports back to the bot that called it", () => {
  it("shows the start acknowledgement and wakes the caller once, even when the worker is reused", async () => {
    const h = fixture();
    try {
      const request = { id: "R1", role: "bot" as const, text: ASK, date: 0 };
      h.conversations.receiveBotMention(request, h.caller);
      await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
      h.flux.onWorkerOutput({ kind: "subagentStarted", id: "W1", description: "deploy-botling-relay", type: "claude-worker", prompt: "Deploy the relay.", background: true });
      h.flux.onWorkerOutput({ kind: "subagentStarted", id: "W2", description: "verify-botling-relay", type: "claude-worker", prompt: "Verify it.", background: true });
      await answer(h.flux, "已經開始部署。");
      await vi.waitFor(() => expect(fromFlux(h.caller)).toHaveLength(1));

      h.flux.workerNote({ id: "W1", kind: "report", name: "deploy-botling-relay", message: "Still working", files: [] }, "Still working");
      await answer(h.flux, "部署還在跑。", "app");
      expect(route(h)?.reportTurn).toBeUndefined();
      expect(route(h)?.workerId).toBe("W1");
      botInternals(h.flux).workerReport("deployment done", "W1");
      await answer(h.flux, "中繼站已經上線。", "app");
      h.conversations.receiveBotMention(request, h.caller);
      botInternals(h.flux).workerReport("verification done", "W2");
      await answer(h.flux, "額外驗證完成。", "app");
      botInternals(h.flux).workerReport("a later run of the same worker", "W1");
      await answer(h.flux, "另一輪工作完成。", "app");

      expect(fromFlux(h.caller)).toEqual(["已經開始部署。", "額外驗證完成。"]);
      expect(h.woken).toHaveLength(1);
      expect(h.woken[0]).toContain("額外驗證完成。");
      const result = h.caller.lines().find((line) => line.text === "額外驗證完成。")!;
      const archive = readFileSync(join(h.folder, ".bot", "archive", `${archiveMonth(result.date)}.md`), "utf8");
      expect(archive.match(/flux-k8s \(Claude\): 額外驗證完成。/g)).toHaveLength(1);
      expect(h.flux.lines().some((line) => line.text === "另一輪工作完成。")).toBe(true);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("keeps a worker question local and returns the final result even with a silent acknowledgement", () => withFixture(async (h) => {
    await delegate(h, "");
    expect(h.woken).toEqual([]);
    h.flux.workerNote({ id: "W1", kind: "question", name: "deploy", message: "Which registry?", files: [] }, "Which registry?");
    await answer(h.flux, "I answered the worker locally.", "app");
    expect(fromFlux(h.caller)).toEqual([]);
    expect(h.woken).toEqual([]);
    report(h);
    await answer(h.flux, "Final deployment.", "app");
    expect(fromFlux(h.caller)).toEqual(["Final deployment."]);
    expect(h.woken).toHaveLength(1);
  }));

  it.each(["new worker", "active steer", "same worker restarted"])("waits for downstream work (%s)", (kind) => withFixture(async (h) => {
    await delegate(h);
    report(h);
    await vi.waitFor(() => expect(h.flux.turn?.relayTo?.workerId).toBe("W1"));
    const next = kind === "same worker restarted" ? "W1" : "W2";
    if (kind === "active steer") h.flux.onWorkerOutput({ kind: "subagentUser", parent: next, text: "Verify the deploy.", from: "coordinator" });
    else start(h, next);
    await answer(h.flux, "Verifying now.", "app");
    expect(h.woken).toEqual([]);
    report(h, next);
    await answer(h.flux, "Final verification.", "app");
    expect(fromFlux(h.caller)).toEqual(["started", "Final verification."]);
    expect(h.woken).toHaveLength(1);
  }));

  it("closes a failed guest call-in before a late worker report", () => withFixture(async (h) => {
    h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
    await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
    start(h, "W1");
    h.flux.finishTurn(h.flux.turn!, "failed");
    await vi.waitFor(() => expect(h.woken).toHaveLength(1));
    expect(route(h)).toBeUndefined();
    report(h);
    await answer(h.flux, "Late report.", "app");
    expect(h.woken).toHaveLength(1);
  }));

  it("treats a foreground component editor as work completed in the guest turn", () => withFixture(async (h) => {
    h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
    await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
    start(h, "editor", "ccb-core:component-editor", false);
    await answer(h.flux, "Edited the component.");
    await vi.waitFor(() => expect(h.woken).toHaveLength(1));
    expect(route(h, "editor")).toBeUndefined();
  }));

  it.each(["worker", "active report", "queued report"])("notifies once when the %s is stopped", (path) => withFixture(async (h) => {
    await delegate(h);
    if (path === "worker") {
      const stopped = { kind: "subagentEnded", id: "W1", status: "stopped", summary: "" } as const;
      h.flux.onWorkerOutput(stopped);
      h.flux.onWorkerOutput(stopped);
    } else {
      if (path === "queued report") {
        h.flux.send("Keep the head busy.");
        await vi.waitFor(() => expect(h.flux.turn?.origin).toBe("user"));
      }
      report(h);
      const turn = path === "active report" ? h.flux.turn : h.flux.queue[0];
      expect(turn?.relayTo?.workerId).toBe("W1");
      await h.flux.stop(turn!.id);
      if (path === "queued report") await answer(h.flux, "An unrelated user reply.", "user");
    }
    expect(route(h)).toBeUndefined();
    expect(h.woken).toHaveLength(1);
    expect(h.woken[0]).toMatch(/stopped/);
    report(h);
    await answer(h.flux, "late", "app");
    expect(h.woken).toHaveLength(1);
  }));

  it("keeps a result due across automatic network continuation", () => withFixture(async (h) => {
    await delegate(h);
    report(h);
    const cut = h.flux.turn!;
    h.flux.progress.holdCallIn(cut.relayTo);
    cut.relayTo = undefined;
    h.flux.progress.recordOutage({ turnFailed: true });
    h.flux.finishTurn(cut, "failed", "network interrupted");
    expect(h.woken).toEqual([]);
    h.flux.networkRestored();
    await answer(h.flux, "Final after recovery.", "app");
    expect(fromFlux(h.caller)).toEqual(["started", "Final after recovery."]);
    expect(h.woken).toHaveLength(1);
  }));

  it("closes an interrupted report on startup without replaying its worker", async () => {
    const h = fixture();
    try {
      await delegate(h);
      report(h);
      expect(h.flux.turn?.relayTo?.reportTurn).toBeTruthy();
    } finally { await h.core.shutdown(); vi.restoreAllMocks(); }
    const reopened = fixture(h.paths);
    try {
      reopened.core.activate();
      expect(reopened.woken).toHaveLength(1);
      expect(reopened.woken[0]).toContain("app restarted");
      expect(route(reopened)).toBeUndefined();
      expect(reopened.caller.lines().filter((line) => line.text.includes("app restarted"))).toHaveLength(1);
    } finally { await reopened.core.shutdown(); vi.restoreAllMocks(); }
  });

  it("leaves a failed caller write retryable without duplicating a line", () => withFixture(async (h) => {
    await delegate(h);
    report(h);
    const turn = h.flux.turn!;
    vi.spyOn(h.caller.store, "saveMessages").mockImplementationOnce(() => { throw new Error("test write failure"); });
    await answer(h.flux, "Final deployment.", "app");
    expect(fromFlux(h.caller)).toEqual(["started"]);
    expect(route(h)?.reportTurn).toBe(turn.id);
    const record = h.flux.lines().find((line) => line.text === "Final deployment.")!;
    h.flux.workers.relayFollowUp(turn, "done", record);
    h.flux.workers.relayFollowUp(turn, "done", record);
    expect(fromFlux(h.caller)).toEqual(["started", "Final deployment."]);
    expect(h.woken).toHaveLength(1);
    expect(route(h)).toBeUndefined();
  }));

  it("delivers a report whose only result is an in-place card update", () => withFixture(async (h) => {
    await delegate(h);
    h.flux.add({ id: "card", role: "bot", text: "", date: 0, displays: [{ name: "status", id: "deploy", data: '{"done":false}', at: 0 }] });
    report(h);
    await answer(h.flux, '<show name="status" id="deploy">{"done":true}</show>', "app");
    expect(h.flux.line("card")?.displays?.[0]?.data).toBe('{"done":true}');
    expect(h.caller.lines().find((line) => line.sourceID === FLUX && line.displays)?.displays?.[0]?.data).toBe('{"done":true}');
    expect(h.woken).toHaveLength(1);
    expect(h.woken[0]).toContain("the result is a card");
  }));

  it("names a guest when backfilling the archive from persisted chat", () => withFixture(async (h) => {
    const line = { id: "A69AED53-D96D-435A-8F4D-C52E5D21B086", role: "bot" as const, text: "Guest reply.", sourceID: FLUX, engine: "claude", date: 0 };
    h.caller.records.push(line);
    h.caller.persist();
    h.caller.activateStartup();
    const archive = readFileSync(join(h.folder, ".bot", "archive", `${archiveMonth(line.date)}.md`), "utf8");
    expect(archive).toContain("flux-k8s (Claude): Guest reply.");
  }));
});
