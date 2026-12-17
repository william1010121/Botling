// The Antigravity head's conversation size, for a new session at AGY_FRESH_SESSION_TOKENS (capabilities.ts). agy 1.5.32 sends
// session/update usage_update after each model call: `used` is the conversation's tokens now (a live session, 2026-12-17:
// 10300 → 10446 → 10745 over one turn of three calls), `size` the model's window. A turn's result carries the last `used`.
import { afterEach, expect, it } from "vitest";
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { AGY_FRESH_SESSION_TOKENS, ENGINE_CAPABILITIES } from "../../src/core/agent/capabilities";

const clients: AgyAcpProtocol[] = [];
afterEach(() => { clients.splice(0).forEach((c) => c.close()); });
const tick = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };

function harness(worker = false) {
  const frames: any[] = [], items: any[] = [];
  const client = new AgyAcpProtocol({ command: "/Users/x/.local/bin/agy", cwd: "/owned", sessionId: "old", resume: false, worker }, (m) => frames.push(m), (i) => items.push(i), () => {});
  clients.push(client);
  const reply = (result: any) => client.receive({ jsonrpc: "2.0", id: frames.findLast((f) => f.method && f.id).id, result });
  const usage = (sessionId: string, used: unknown) => client.receive({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used, size: 1048576 } } });
  const turn = async (calls: unknown[], session = "s") => {
    const prompts = () => frames.filter((f) => f.method === "session/prompt").length;
    const before = prompts();
    const done = client.send("hi", `u${frames.length}`);
    for (let i = 0; i < 50 && prompts() === before; i++) await tick();
    if (prompts() === before) throw new Error("the turn's prompt was not sent");
    for (const used of calls) usage(session, used);
    client.receive({ jsonrpc: "2.0", id: frames.findLast((f) => f.method === "session/prompt").id, result: { stopReason: "end_turn" } });
    await done;
    return items.findLast((i) => i.kind === "result");
  };
  return { client, frames, items, reply, usage, turn };
}

async function started(h: ReturnType<typeof harness>) {
  const first = h.client.send("hi", "u0");
  h.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" } });
  await tick();
  h.reply({ sessionId: "s" });
  for (let i = 0; i < 3; i++) { await tick(); h.reply({ configOptions: [{ id: "mode", currentValue: "default" }] }); }
  await tick();
  h.usage("s", 10300);
  h.client.receive({ jsonrpc: "2.0", id: h.frames.findLast((f) => f.method === "session/prompt").id, result: { stopReason: "end_turn" } });
  await first;
  // The per-turn mode check answers itself from here on.
  const write = (h.client as any).write;
  (h.client as any).write = (m: any) => { write(m); if (m.method === "session/set_config_option") queueMicrotask(() => h.reply({ configOptions: [{ id: "mode", currentValue: "default" }] })); };
}

it("a turn's result carries the conversation's size after its last model call", async () => {
  const h = harness();
  await started(h);
  expect(h.items.findLast((i) => i.kind === "result")).toMatchObject({ context: 10300 });
  expect(await h.turn([150_200, 151_000])).toMatchObject({ context: 151_000 });
});

it("another session's update, or a value that is no count, changes nothing", async () => {
  const h = harness();
  await started(h);
  expect(await h.turn([20_000, -1, 1.5, "200000", null])).toMatchObject({ context: 20_000 });
  const before = h.items.length;
  h.usage("other", 400_000);
  expect(h.items.length).toBe(before);
  expect(await h.turn([])).toMatchObject({ context: 20_000 });
});

it("150k is the one cap, and only Antigravity heads have one", () => {
  expect(AGY_FRESH_SESSION_TOKENS).toBe(150_000);
  expect(ENGINE_CAPABILITIES.agy.freshSessionAtContext).toBe(AGY_FRESH_SESSION_TOKENS);
  expect(ENGINE_CAPABILITIES.claude.freshSessionAtContext).toBeNull();
  expect(ENGINE_CAPABILITIES.codex.freshSessionAtContext).toBeNull();
});
