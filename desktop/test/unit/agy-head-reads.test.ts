// An Antigravity head's read_file is not held to its own files (the 2026-12-17 read scope was reverted on 2026-12-19, the
// user: "直接撤回 12-17 全部硬擋，只留 prompt 提醒"). Its profile's hooks.json has no read_file hook, and Botling answers a
// read_file permission as it did before 12-17: Full permission allows it, approval mode shows the user a card. Nothing is
// refused for its path (a project file, or Botling's own quota-history.json).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => true }));
vi.mock("../../src/core/process/tree", async (original) => ({ ...await original<any>(), processTreeAdapter: () => ({ spawn() { throw Error("Real process spawning forbidden"); } }) }));
vi.mock("../../src/core/agent/agy-acp-verify", () => ({ verifyAcpRuntime() {} }));
// The shipped helper's bytes are a packaged build's; here no helper is checked.
vi.mock("../../src/core/agent/agy-mcp", async (original) => ({ ...await original<any>(), verifyAgyFileHelper() {} }));
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { buildAgy15PolicyHooks } from "../../src/core/agent/agy-worker-policy";
import type { AgyConfig } from "../../src/core/agent/agy";

const dirs: string[] = [];
const clients: AgyAcpProtocol[] = [];
const heads: AgyAcpHead[] = [];
afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await Promise.all(heads.splice(0).map((h) => h.terminate()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tick = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };

function world() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agy-head-reads-")));
  dirs.push(root);
  const project = join(root, "project"), home = join(root, "agy-acp", "bot-1");
  mkdirSync(join(project, "src"), { recursive: true }); mkdirSync(join(project, ".bot"), { recursive: true }); mkdirSync(home, { recursive: true });
  writeFileSync(join(project, "src", "main.ts"), "x");
  const quota = join(root, "Library", "Application Support", "Botling 3", "server", "quota-history.json");
  return { root, project, home, quota };
}

const groups = (hooks: Record<string, any>) => hooks["botling-policy"].PreToolUse as { matcher: string }[];

describe("an Antigravity head's read_file (no 12-17 read scope)", () => {
  it("its policy hooks have no read_file hook, in either mode", () => {
    for (const full of [false, true]) {
      expect(groups(buildAgy15PolicyHooks({ worker: false, full })).some((g) => g.matcher === "^read_file$"), String(full)).toBe(false);
    }
  });

  it("its ACP profile's hooks.json has no read_file hook", () => {
    const w = world();
    const bin = join(w.root, "bin");
    mkdirSync(bin); writeFileSync(join(bin, "botling-agy-file-helper"), "");
    const head = new AgyAcpHead({ command: join(bin, "agy"), cwd: w.project, acpHome: w.home, sessionId: "s", resume: false }, { onItem() {}, onExit() {} });
    heads.push(head);
    // The spawn itself is forbidden here (it throws after the profile is written).
    expect(() => head.start()).toThrow(/spawning forbidden/);
    const hooks = JSON.parse(readFileSync(join(w.home, "config", "hooks.json"), "utf8"));
    expect(groups(hooks).some((g) => g.matcher === "^read_file$")).toBe(false);
  });

  describe("the permission answer (agy-acp-protocol.ts)", () => {
    function harness(config: Partial<AgyConfig>) {
      const frames: any[] = [], items: any[] = [];
      const client = new AgyAcpProtocol({ command: "/Users/x/.local/bin/agy", cwd: "/owned", sessionId: "old", resume: false, ...config },
        (m) => frames.push(m), (i) => items.push(i), () => {}, { localToolEvents: true });
      clients.push(client);
      const reply = (result: any) => client.receive({ jsonrpc: "2.0", id: frames.findLast((f) => f.method && f.id).id, result });
      return { client, frames, items, reply };
    }
    async function inTurn(h: ReturnType<typeof harness>) {
      const turn = h.client.send("hi", "u1");
      h.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
      await tick();
      h.reply({ sessionId: "s" });
      for (let i = 0; i < 3; i++) { await tick(); h.reply({ configOptions: [{ id: "mode", currentValue: "default" }] }); }
      await tick();
      return { turn };
    }
    let nextId = 300;
    const ask = (h: ReturnType<typeof harness>, rawInput: unknown) => {
      const id = nextId++;
      h.client.receive({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s",
        toolCall: { sessionUpdate: "tool_call", toolCallId: `c${id}`, name: "read_file", kind: "read", status: "pending", rawInput },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
      return h.frames.find((f) => f.id === id && f.result)?.result.outcome;
    };
    const end = (h: ReturnType<typeof harness>) => h.client.receive({ jsonrpc: "2.0", id: h.frames.findLast((f) => f.method === "session/prompt").id, result: { stopReason: "end_turn" } });

    it("approval mode: a project file and quota-history.json are asked on a card, never refused by Botling", async () => {
      const w = world();
      const h = harness({ cwd: w.project, acpHome: w.home, bypassPermissions: false });
      const { turn } = await inTurn(h);
      for (const path of [join(w.project, "src", "main.ts"), w.quota]) {
        expect(ask(h, { Path: path }), path).toBeUndefined();
        expect(h.items.filter((i) => i.kind === "permission").at(-1)?.summary, path).toContain(JSON.stringify(path).slice(1, -1));
      }
      const cards = h.items.filter((i) => i.kind === "permission");
      expect(cards).toHaveLength(2);
      // The user's Allow reaches agy as it did before 12-17.
      for (const card of cards) h.client.answer(card.requestId, true);
      expect(h.frames.filter((f) => f.result?.outcome?.optionId === "allow")).toHaveLength(2);
      end(h);
      await turn;
    });
  });
});
