// app_wait runs a command of the worker's choosing outside its sandbox, so every engine's way to it asks as for the
// worker's own shell calls. One test per route.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ClaudeStreamEvents } from "../../src/core/agent/claude-worker-events";
import { CodexSession } from "../../src/core/agent/codex";
import { codexWorkerTools } from "../../src/core/agent/codex-types";
import { headArguments, type HeadConfig } from "../../src/core/agent/head";
import { AgyMcpBridge } from "../../src/core/agent/agy-mcp";

/** A worker's bridge: its approval cards, the waits that reached the app, and whether it offers app_wait. */
function bridge(options: { full?: boolean; waits?: boolean } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "botling-wait-mcp-"));
  mkdirSync(join(cwd, "private-profile"));
  const cards: string[] = [], waited: unknown[] = [];
  const b = new AgyMcpBridge(cwd, join(cwd, "private-profile"), undefined, undefined, undefined, () => options.full === true,
    (item) => { if (item.kind === "permission") cards.push(item.requestId); }, [], () => ({}), undefined, undefined, {}, [], true, undefined,
    options.waits === false ? undefined : async (args) => { waited.push(args); return { waiting: true }; });
  return { b, cards, waited };
}
const ARGS = { label: "job", command: "cat state.txt" };

describe("app_wait permissions", () => {
  it("Claude: never pre-allowed, and its card offers no Always", () => {
    const config = { command: "claude", cwd: "/w", sessionId: "s", resume: false, allowedTools: [], appMcp: { server: "botling", tools: [{ name: "app_wait" }, { name: "app_progress" }, { name: "app_notify_owner" }] } } as unknown as HeadConfig;
    const args = headArguments(config);
    const allowed = args[args.indexOf("--allowedTools") + 1]!;
    expect(allowed).toContain("mcp__botling__app_notify_owner");
    expect(allowed).not.toContain("app_wait");
    expect(allowed).not.toContain("app_progress");
    const events = new ClaudeStreamEvents();
    const card = (tool: string) => events.event({ kind: "permission", requestId: "p", tool, summary: "", input: {} });
    expect(card("mcp__botling__app_wait")).toMatchObject({ noAlways: true });
    expect(card("mcp__botling__app_progress")).toMatchObject({ noAlways: true });
    expect(card("Bash")).not.toHaveProperty("noAlways");
  });

  it("Antigravity: asks with no grant, a grant is used once, a full-permission turn does not ask, a closed bridge refuses", async () => {
    const asked = bridge();
    const denied = expect(asked.b.invoke("app_wait", ARGS)).rejects.toThrow("did not approve");
    expect(asked.cards).toHaveLength(1);
    asked.b.answer(asked.cards[0]!, false);
    await denied;
    expect(asked.waited).toEqual([]);

    asked.b.grant("botling_app_wait", ARGS);
    await asked.b.invoke("app_wait", ARGS);
    expect([asked.cards.length, asked.waited.length]).toEqual([1, 1]);
    const again = expect(asked.b.invoke("app_wait", ARGS)).rejects.toThrow("did not approve");
    expect(asked.cards).toHaveLength(2);
    asked.b.answer(asked.cards[1]!, false);
    await again;

    const full = bridge({ full: true });
    full.b.beginTurn();
    await full.b.invoke("app_wait", ARGS);
    expect([full.cards.length, full.waited.length]).toEqual([0, 1]);

    // Allowed, but the bridge closed before the answer was read.
    const closing = bridge();
    const late = expect(closing.b.invoke("app_wait", ARGS)).rejects.toThrow("did not approve");
    closing.b.answer(closing.cards[0]!, true);
    await closing.b.close();
    await late;
    expect(closing.waited).toEqual([]);
  });

  it("Antigravity: app_progress asks like app_wait, and clearing runs nothing so it asks nobody", async () => {
    const asked = bridge();
    const denied = expect(asked.b.invoke("app_progress", ARGS)).rejects.toThrow("did not approve");
    expect(asked.cards).toHaveLength(1);
    asked.b.answer(asked.cards[0]!, false);
    await denied;
    expect(asked.waited).toEqual([]);
    asked.b.grant("botling_app_progress", ARGS);
    await asked.b.invoke("app_progress", ARGS);
    await asked.b.invoke("app_progress", {});
    expect([asked.cards.length, asked.waited]).toEqual([1, [ARGS, {}]]);
  });

  it("Antigravity and Codex do not offer it to a worker that cannot wait", () => {
    expect(bridge().b.tools.map((tool) => tool.name)).toContain("app_wait");
    expect(bridge({ waits: false }).b.tools.map((tool) => tool.name)).not.toContain("app_wait");
    expect(codexWorkerTools(undefined).map((tool) => tool.name)).toContain("app_wait");
    expect(codexWorkerTools(undefined, false).map((tool) => tool.name)).not.toContain("app_wait");
    expect(bridge().b.tools.map((tool) => tool.name)).toContain("app_progress");
    expect(bridge({ waits: false }).b.tools.map((tool) => tool.name)).not.toContain("app_progress");
    expect(codexWorkerTools(undefined, false).map((tool) => tool.name)).not.toContain("app_progress");
  });
});
