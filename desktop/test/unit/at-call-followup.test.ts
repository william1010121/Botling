// A bot called in with @ by another bot that starts a worker for the request reports back to the caller:
// the turns it takes on that worker's notes and reports are posted in the caller's chat and wake the caller,
// as its @ answer is. Its other turns (its own chat with the user) are not. The case is flux-k8s of
// 2026-11-08 20:00: it started worker `deploy-botling-relay` for botling's @, then asked (20:06) and reported
// the relay live (20:13) in its own chat only, and botling never heard.
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import { archiveMonth } from "../../src/core/briefing";
import type { AgentHead } from "../../src/core/bot/types";
import type { Bot } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { tempDir } from "../helpers";
import { claudeHarness } from "../claude-workers-fake";
import { botInternals, fake, forceEngine } from "../helpers/typed-fakes";

const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const FLUX = "6AC64E3A-C7D7-4000-8000-000000000001";

function fixture() {
  const dir = tempDir("at-call-followup");
  const folder = tempDir("at-call-followup-botling");
  const fluxFolder = tempDir("at-call-followup-flux");
  for (const f of [folder, fluxFolder]) mkdirSync(join(f, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: BOTLING, name: "botling", folder, avatar: "triangle" });
  saveProjectRow(dir, { id: FLUX, name: "flux-k8s", folder: fluxFolder, avatar: "cloud" });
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
  return { core, conversations, caller, flux, woken, folder };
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

/** The managed-worker start item and its app-delivered report both carry the run. */
function started(bot: Bot, id: string, run: number) {
  bot.onWorkerOutput({ kind: "subagentStarted", id, description: "deploy", type: "claude-worker", prompt: "Deploy.", background: true,
    execution: { run, ownerSessionId: null, threadId: null, turnId: null } });
}

function report(bot: Bot, id: string, run: number) {
  expect(botInternals(bot).workerReport(`<app_task_result task_id="${id}" run="${run}">done</app_task_result>`, id, run)).toBe(true);
}

describe("a bot called in with @ that starts a worker reports back to the bot that called it", () => {
  it("wakes the caller for the acknowledgment and one report from the @ run, then keeps later runs local", async () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
      await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
      started(h.flux, "W1", 1);
      await answer(h.flux, "已經開始部署。");
      await vi.waitFor(() => expect(fromFlux(h.caller)).toEqual(["已經開始部署。"]));
      expect(h.woken).toHaveLength(1);

      report(h.flux, "W1", 1);
      await answer(h.flux, "中繼站已經上線。", "app");
      expect(fromFlux(h.caller)).toEqual(["已經開始部署。", "中繼站已經上線。"]);
      expect(h.woken).toHaveLength(2);
      expect(h.woken[1]).toContain("中繼站已經上線。");

      report(h.flux, "W1", 1);
      await answer(h.flux, "run 1 replayed", "app");
      for (const run of [2, 3]) {
        h.flux.send(`請繼續部署 ${run}`);
        await vi.waitFor(() => expect(h.flux.turn?.origin).toBe("user"));
        started(h.flux, "W1", run);
        await answer(h.flux, `開始第 ${run} 輪。`, "user");
        report(h.flux, "W1", run);
        await answer(h.flux, `第 ${run} 輪完成。`, "app");
        expect(h.flux.lines().some((line) => line.text === `第 ${run} 輪完成。`)).toBe(true);
      }
      expect(fromFlux(h.caller)).toEqual(["已經開始部署。", "中繼站已經上線。"]);
      expect(h.woken).toHaveLength(2);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("tells the caller when the @ run's report is answered only by updating a card", async () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
      await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
      started(h.flux, "W1", 1);
      await answer(h.flux, '已經開始部署。\n<show name="status" id="deploy">{"step":1}</show>');
      await vi.waitFor(() => expect(h.woken).toHaveLength(1));
      report(h.flux, "W1", 1);
      await answer(h.flux, '<show name="status" id="deploy">{"step":2}</show>', "app");
      await vi.waitFor(() => expect(h.caller.appNotice).toHaveBeenCalledWith(expect.stringContaining("it said nothing")));
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("hands a restarted Claude worker's outstanding @ to the run that resumes it", async () => {
    const h = fixture();
    const before = claudeHarness();
    let after: ReturnType<typeof claudeHarness> | undefined;
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
      await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
      const { task_id: id } = await before.workers.core.handoff("claude-process", { instructions: "Deploy the relay." });
      for (const item of before.items.splice(0)) h.flux.onWorkerOutput(item);
      await answer(h.flux, "已經開始部署。");
      await vi.waitFor(() => expect(h.woken).toHaveLength(1));

      const worker = before.heads[0]!;
      before.say(worker, { kind: "init", sessionId: worker.config.sessionId });
      await before.workers.close();
      expect(before.reports).toEqual([]);
      h.flux.workers.callInWorkBook = null; // Reload the persisted route, as on app restart.
      after = claudeHarness(before.dir);
      expect(after.workers.core.get(id)).toMatchObject({ status: "interrupted", run: 1, report: { state: "none" } });
      expect(await after.workers.tool("app_send_message", { task_id: id, message: "繼續部署。" })).toMatchObject({ run: 2 });
      for (const item of after.items.splice(0)) h.flux.onWorkerOutput(item);
      h.flux.workers.callInWorkBook = null;
      expect(h.flux.workers.callInWork.relay(id, "report", 1)).toBeUndefined();
      expect(h.flux.workers.callInWork.relay(id, "report", 2)?.caller).toBe(BOTLING);

      after.result(after.heads[0]!, "Relay is live.");
      expect(after.reports).toEqual([{ id, run: 2, text: expect.stringContaining("Relay is live.") }]);
      const { text, run } = after.reports[0]!;
      expect(botInternals(h.flux).workerReport(text, id, run)).toBe(true);
      await answer(h.flux, "重啟後部署完成。", "app");
      expect(fromFlux(h.caller)).toEqual(["已經開始部署。", "重啟後部署完成。"]);
      expect(h.woken).toHaveLength(2);
    } finally {
      await after?.workers.close();
      await before.workers.close();
      vi.restoreAllMocks();
      await h.core.shutdown();
    }
  });

  it("relays a Codex report turn using the run carried by backgroundTurn", async () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
      await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
      h.flux.onWorkerOutput({ kind: "subagentStarted", id: "W1", description: "deploy", type: "codex-worker",
        prompt: "Deploy.", background: true, execution: { run: 3, ownerSessionId: null, threadId: null, turnId: null } });
      await answer(h.flux, "已經開始部署。");
      await vi.waitFor(() => expect(h.woken).toHaveLength(1));
      forceEngine(h.flux, "codex");
      const head = fake<AgentHead>({});
      h.flux.headRun.head = head;
      h.flux.onItem(head, { kind: "backgroundTurn", taskId: "W1", run: 3 });
      await answer(h.flux, "Codex 部署完成。", "background");
      expect(fromFlux(h.caller)).toEqual(["已經開始部署。", "Codex 部署完成。"]);
      expect(h.woken).toHaveLength(2);
    } finally {
      h.flux.headRun.head = null;
      forceEngine(h.flux, "claude");
      vi.restoreAllMocks();
      await h.core.shutdown();
    }
  });

  it("relays its turn on a note from that worker (app_notify_owner), and nothing for a worker it started in its own chat", async () => {
    const h = fixture();
    try {
      // A worker started in its own turn: its report stays in its own chat.
      h.flux.send("請部署 docs");
      await vi.waitFor(() => expect(h.flux.turn?.origin).toBe("user"));
      started(h.flux, "W0", 1);
      await answer(h.flux, "開始部署 docs。", "user");
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
      await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
      started(h.flux, "W1", 1);
      await answer(h.flux, "已經開始部署。");
      await vi.waitFor(() => expect(fromFlux(h.caller)).toHaveLength(1));
      report(h.flux, "W0", 1);
      await answer(h.flux, "docs 部署好了。", "app");
      h.flux.workerNote({ id: "W1", run: 1, kind: "question", name: "deploy-botling-relay", message: "Which registry?", files: [] }, "<app_worker_note kind=\"question\">Which registry?</app_worker_note>");
      await answer(h.flux, "worker 問要用哪個 registry，請問要用 registry.driseam.com 嗎？", "app");
      await vi.waitFor(() => expect(fromFlux(h.caller)).toHaveLength(2));
      expect(fromFlux(h.caller)[1]).toContain("registry.driseam.com");
      expect(fromFlux(h.caller).join("\n")).not.toContain("docs");
      expect(h.woken).toHaveLength(2);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("names a guest when backfilling the archive from persisted chat", async () => {
    const h = fixture();
    try {
      const line = { id: "A69AED53-D96D-435A-8F4D-C52E5D21B086", role: "bot" as const, text: "Guest reply.", sourceID: FLUX, engine: "claude", date: 0 };
      h.caller.records.push(line);
      h.caller.persist();
      h.caller.activateStartup();
      const archive = readFileSync(join(h.folder, ".bot", "archive", `${archiveMonth(line.date)}.md`), "utf8");
      expect(archive).toContain("flux-k8s (Claude): Guest reply.");
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });
});
