// R16 acceptance fixture: prints the chat page states (JSON) that capture-satellite-badge.cjs feeds to the built chat
// page (out/renderer/chat.html) through window.ccb.setState, made by the app's own payload code. No core, no engine.
import { SubagentView, type BotView, type MessageView, type SatelliteHostView, type StepView } from "../../src/contract";
import { subagentView } from "../../src/core/bot";
import { readSubagent, SubagentBook } from "../../src/core/subagents";
import { chatState, subagentState } from "../../src/renderer/payload";

const bot: BotView = { id: "B", name: "botling", role: "main", avatar: "square", folder: "/w", phase: "awake", working: true, approvals: 0, unread: 0, subagents: 4, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const host = (state: SatelliteHostView["state"]): SatelliteHostView => ({ place: "gpu/api", state });
const receipt = (id: string, title: string, status: "running" | "completed", count: number, satellite?: SatelliteHostView): StepView =>
  ({ id, kind: "subagent", tool: "app_handoff", title, detail: null, output: null, failed: false, done: status !== "running", status, count, ...(satellite ? { satellite } : {}) });
const chat = (lang: string) => {
  const zh = lang === "zh-Hant";
  const messages: MessageView[] = [
    { id: "u1", role: "user", text: zh ? "在 GPU 機上跑一次測試，本機也檢查一下" : "Run the tests on the GPU box, and check here too", time: "2026-12-15T05:00:00Z" },
    { id: "m1", role: "bot", text: zh ? "交給三個工作者：一個在本機，兩個在衛星機 gpu 上。" : "Handed to three workers: one here, two on the gpu satellite.", time: "2026-12-15T05:00:10Z",
      steps: [receipt("w-local", "Reviewer", "running", 3), receipt("w-live", "Tester", "running", 5, host("live")), receipt("w-off", "Bench", "running", 2, host("offline"))] },
    { id: "m2", role: "bot", text: zh ? "較早那一輪（衛星機已移除）：" : "An earlier round (the satellite was removed since):", time: "2026-12-15T05:01:00Z",
      steps: [receipt("w-gone", "Profiler", "completed", 7, { place: "lab/repo", state: "gone" })] },
  ];
  return chatState(bot, { botId: "B", messages, running: null, live: [] }, new Date(), null, { lang }).state;
};
const worker = (lang: string) => {
  const child = readSubagent({
    id: "w-off", description: "Bench", prompt: "Run the benchmark on the gpu box.", type: "claude-worker", status: "running", background: true, startedAt: Date.parse("2026-12-15T05:00:10Z"), runtime: { engine: "claude" },
    steps: [
      { id: "s1", kind: "text", title: "Looking at /home/ana/src/api on gpu.", failed: false, done: true },
      { id: "s2", kind: "tool", tool: "Bash", title: "Run the benchmark", detail: "npm run bench -- --filter api", failed: false, done: true, output: "api.parse  12.4 ms\napi.route   3.1 ms" },
      { id: "s3", kind: "text", title: "Parse is the slow step; trying the cached tokenizer next.", failed: false, done: true },
    ],
  })!;
  const book = new SubagentBook([child]);
  book.satelliteOf = () => host("offline");
  return { ...subagentState(bot, SubagentView.parse(subagentView(child, bot.name, book, "claude"))).state, lang };
};
process.stdout.write(JSON.stringify({ chat: { en: chat("en"), "zh-Hant": chat("zh-Hant") }, worker: { en: worker("en"), "zh-Hant": worker("zh-Hant") } }));
