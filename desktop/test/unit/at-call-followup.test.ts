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
      botInternals(h.flux).workerReport("deployment done", "W1");
      await answer(h.flux, "中繼站已經上線。", "app");
      h.conversations.receiveBotMention(request, h.caller);
      botInternals(h.flux).workerReport("verification done", "W2");
      await answer(h.flux, "額外驗證完成。", "app");
      botInternals(h.flux).workerReport("a later run of the same worker", "W1");
      await answer(h.flux, "另一輪工作完成。", "app");

      expect(fromFlux(h.caller)).toEqual(["已經開始部署。", "中繼站已經上線。"]);
      expect(h.woken).toHaveLength(1);
      expect(h.woken[0]).toContain("中繼站已經上線。");
      const result = h.caller.lines().find((line) => line.text === "中繼站已經上線。")!;
      const archive = readFileSync(join(h.folder, ".bot", "archive", `${archiveMonth(result.date)}.md`), "utf8");
      expect(archive.match(/flux-k8s \(Claude\): 中繼站已經上線。/g)).toHaveLength(1);
      expect(h.flux.lines().some((line) => line.text === "另一輪工作完成。")).toBe(true);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("relays its turn on a note from that worker (app_notify_owner), and nothing for a worker it started in its own chat", async () => {
    const h = fixture();
    try {
      // A worker started in its own turn: its report stays in its own chat.
      h.flux.send("請部署 docs");
      await vi.waitFor(() => expect(h.flux.turn?.origin).toBe("user"));
      h.flux.onWorkerOutput({ kind: "subagentStarted", id: "W0", description: "deploy-docs", type: "claude-worker", prompt: "Deploy docs.", background: true });
      await answer(h.flux, "開始部署 docs。", "user");
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.caller);
      await vi.waitFor(() => expect(h.flux.turn?.callIn).toBe(BOTLING));
      h.flux.onWorkerOutput({ kind: "subagentStarted", id: "W1", description: "deploy-botling-relay", type: "claude-worker", prompt: "Deploy the relay.", background: true });
      await answer(h.flux, "已經開始部署。");
      await vi.waitFor(() => expect(fromFlux(h.caller)).toHaveLength(1));
      botInternals(h.flux).workerReport("<app_task_result task_id=\"W0\">docs done</app_task_result>", "W0");
      await answer(h.flux, "docs 部署好了。", "app");
      h.flux.workerNote({ id: "W1", kind: "question", name: "deploy-botling-relay", message: "Which registry?", files: [] }, "<app_worker_note kind=\"question\">Which registry?</app_worker_note>");
      await answer(h.flux, "worker 問要用哪個 registry，請問要用 registry.driseam.com 嗎？", "app");
      await vi.waitFor(() => expect(fromFlux(h.caller)).toHaveLength(2));
      expect(fromFlux(h.caller)[1]).toContain("registry.driseam.com");
      expect(fromFlux(h.caller).join("\n")).not.toContain("docs");
      botInternals(h.flux).workerReport("deployment resolved later", "W1");
      await answer(h.flux, "部署完成。", "app");
      expect(fromFlux(h.caller)).toHaveLength(2);
      expect(h.woken).toHaveLength(1);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });
});
