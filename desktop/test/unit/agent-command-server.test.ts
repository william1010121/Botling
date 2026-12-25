// The owner's follow-up and stop (agent.message / agent.stop, <agent-message> / <agent-stop>) for a worker hosted by a Codex, an
// Antigravity and a Claude bot: only the owner may command; Antigravity cannot steer a worker at work, so its words wait for the run's end.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../src/core/bot";
import { Core } from "../../src/core/server";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { foreign } from "../helpers/typed-fakes";
import { botWorkerReported } from "../helpers/typed-fakes-d";
import { fixture, messages, notices, OTHER, PROJECT, relays, rows, stubTurns, turns, W1, W2 } from "../agent-owner-fake";
import { until } from "../helpers";

const opened: Core[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const core of opened.splice(0)) await core.shutdown(); });

describe.each(["codex", "agy", "claude"] as const)("a worker hosted by a %s bot, moved to another bot", (engine) => {
  const open = () => { stubTurns(); const f = fixture(engine); opened.push(f.core); return f; };

  it("only its owner may follow it up or stop it; a busy host that cannot steer gets the words after the run", async () => {
    const f = open();
    const moved = await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    await expect(f.core.agentMessageCommand(PROJECT, W1, "hi")).rejects.toThrow(/belongs to Helper; only its owner/);
    const sent = await f.core.agentMessageCommand(OTHER, W1, "Also check v2.");
    if (engine === "agy") {
      expect(sent).toMatchObject({ how: "queued", run: null });
      expect(f.host.sent).toEqual([]);
      f.host.states.set(W1, "idle");
      botWorkerReported(f.bots.get(PROJECT)!).workerReported({ kind: "workerReport", id: W1, run: 1, engine, status: "completed", report: "v1 done." });
      await until(() => f.host.sent.length, { what: "the left words to be sent" });
      expect(f.host.sent).toEqual([{ id: W1, text: "Also check v2." }]);
      expect(notices(f.bots, OTHER, /Sent the words you left for "Research the API"; it started run 2/)).toHaveLength(1);
    } else {
      expect(sent).toMatchObject({ how: "steered", run: 1 });
      expect(f.host.sent).toEqual([{ id: W1, text: "Also check v2." }]);
    }
    // The tag form, from the owner and from another bot.
    await f.core.agentTag(f.bots.get(PROJECT)!, { kind: "agentStop", to: moved.agentId });
    expect(f.host.stopped).toEqual([]);
    expect(notices(f.bots, PROJECT, /Did not stop "Research the API"/)).toHaveLength(1);
    f.host.states.set(W1, "running");
    await f.core.agentTag(f.bots.get(OTHER)!, { kind: "agentStop", to: moved.agentId });
    expect(f.host.stopped).toEqual([W1]);
    await expect(f.core.agentStopCommand(OTHER, W1)).rejects.toThrow(/not at work/);
  });

});

describe.each(["codex", "agy", "claude"] as const)("a Resume of a worker hosted by a %s bot", (engine) => {
  it("continues only the interrupted run it was shown, with a saved session, at most once, and is never queued", async () => {
    stubTurns();
    const f = fixture(engine);
    opened.push(f.core);
    const resume = (run: number) => f.core.agentMessageCommand(PROJECT, W1, "Continue from the checkpoint.", run);
    // Missing or wrong inputs refuse (CS-12): no saved session, a run at work, a run that did not stop by an interruption.
    f.host.states.set(W1, "interrupted");
    await expect(resume(1)).rejects.toThrow(/no interrupted run/);
    const list = f.host.listWorkers.bind(f.host);
    vi.spyOn(f.host, "listWorkers").mockImplementation(() => list().map((worker) => ({ ...worker, conversationId: "saved" })));
    for (const state of ["running", "idle", "stopped", "failed"] as const) {
      f.host.states.set(W1, state);
      await expect(resume(1)).rejects.toThrow(/no interrupted run/);
    }
    f.host.states.set(W1, "interrupted");
    await expect(resume(2)).rejects.toThrow(/another run/);
    expect(f.host.sent).toEqual([]);
    const results = await Promise.allSettled([resume(1), resume(1)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(results[0]).toMatchObject({ value: { how: "newRun", run: 2 } });
    expect(f.host.sent).toEqual([{ id: W1, text: "Continue from the checkpoint." }]);
    expect(f.core.agents.byHostBot(PROJECT, W1)?.relay.pendingMessages).toEqual([]);
  });

  it("a Resume the host answers busy is refused, not queued for after the run", async () => {
    stubTurns();
    const f = fixture(engine);
    opened.push(f.core);
    const list = f.host.listWorkers.bind(f.host);
    vi.spyOn(f.host, "listWorkers").mockImplementation(() => list().map((worker) => ({ ...worker, conversationId: "saved" })));
    vi.spyOn(f.host, "sendToWorker").mockImplementation(() => ({ ok: false, busy: true, reason: "This worker is starting or stopping; try again in a moment." }));
    f.host.states.set(W1, "interrupted");
    await expect(f.core.agentMessageCommand(PROJECT, W1, "Continue.", 1)).rejects.toThrow(/starting or stopping/);
    expect(f.core.agents.byHostBot(PROJECT, W1)?.relay.pendingMessages).toEqual([]);
  });
});

describe("a worker's own view shows the words it has not read yet as queued lines", () => {
  it("an Antigravity worker at work: the left words are a queued line until its next run takes them", async () => {
    stubTurns();
    const f = fixture("agy");
    opened.push(f.core);
    await f.core.moveAgent(PROJECT, W1, { kind: "bot", botId: OTHER });
    const base = { id: W1, title: "t", owner: "o", status: "running", type: null, model: null, engine: "agy", runtime: null, outputTokens: null, tokenSpeed: null, execution: null, prompt: "go", steps: [], result: null, startedAt: new Date(0).toISOString(), endedAt: null };
    for (const bot of f.bots.values()) vi.spyOn(bot, "subagentView").mockImplementation(() => foreign<ReturnType<Bot["subagentView"]>>({ subagent: structuredClone(base) }));
    await f.core.agentMessageCommand(OTHER, W1, "Also check v2.");
    const view = f.core.agentView(f.bots.has(PROJECT) ? PROJECT : OTHER, W1);
    expect(view.subagent.steps).toHaveLength(1);
    expect(view.subagent.steps[0]).toMatchObject({ kind: "message", title: "Also check v2.", queued: true, from: "owner" });
    f.host.states.set(W1, "idle");
    botWorkerReported(f.bots.get(PROJECT)!).workerReported({ kind: "workerReport", id: W1, run: 1, engine: "agy", status: "completed", report: "v1 done." });
    await until(() => f.core.agentView(PROJECT, W1).subagent.steps.length === 0, { what: "the queued step to go" });
    expect(f.core.agentView(PROJECT, W1).subagent.steps).toEqual([]);
  });
});
