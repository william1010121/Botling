// An Antigravity coordinator reads only its own files and its cards' preview images (the user, 2026-12-17: "只能看自己卡片的預覽圖
//和自己的檔案，其他都交給 worker"). Checked against agy 1.5.32 (2026-12-17, a short real ACP session):
// - without a PreToolUse hook on read_file, agy reads a workspace file without any session/request_permission;
// - a hook that answers {"decision":"force_ask"} makes agy send session/request_permission, its rawInput {"Path": <absolute>};
// - a permission the client denies ends agy's turn at once, with no reply text (so the head sends the turn again, with why);
// - preview images are offloaded to <home>/antigravity-acp/brain/<conversation>/.system_generated/steps/<n>/media_0.png.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ workers: [] as any[] }));
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => true }));
vi.mock("../../src/core/process/tree", async (original) => ({ ...await original<any>(), processTreeAdapter: () => ({ spawn() { throw Error("Real process spawning forbidden"); } }) }));
vi.mock("../../src/core/agent/agy-acp-verify", () => ({ verifyAcpRuntime() {} }));
// The shipped helper's bytes are a packaged build's; here no helper is checked.
vi.mock("../../src/core/agent/agy-mcp", async (original) => ({ ...await original<any>(), verifyAgyFileHelper() {} }));
vi.mock("../../src/core/agent/agy-worker-router", () => ({ createAgyWorkerHead: (config: any, handlers: any) => {
  const worker = { config, handlers, start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } }; fixture.workers.push(worker); return worker;
} }));
import { AgyAcpProtocol } from "../../src/core/agent/agy-acp-protocol";
import { AgyAcpHead } from "../../src/core/agent/agy-acp-head";
import { buildAgy15PolicyHooks } from "../../src/core/agent/agy-worker-policy";
import { agyCoordinatorScope, agyReadAllowed, type CoordinatorScope } from "../../src/core/agent/coordinator-scope";
import { MAINTAINER_ID } from "../../src/core/store/records";
import type { AgyConfig } from "../../src/core/agent/agy";

const dirs: string[] = [];
const clients: AgyAcpProtocol[] = [];
const heads: AgyAcpHead[] = [];
afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await Promise.all(heads.splice(0).map((h) => h.terminate()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  fixture.workers.length = 0;
});
const tick = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
const settle = () => new Promise<void>((r) => setImmediate(r));

/** A project bot's folder with its .bot, a worktree, source, and an ACP profile with a preview image and a skill. */
function world() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agy-read-scope-")));
  dirs.push(root);
  const project = join(root, "project"), bot = join(project, ".bot"), home = join(root, "agy-acp", "bot-1");
  const conversation = "7f042f41-67be-4ca2-9210-276229490ee7";
  const preview = join(home, "antigravity-acp", "brain", conversation, ".system_generated", "steps", "28", "media_0.png");
  for (const dir of [join(bot, "archive"), join(bot, "worktrees", "w1"), join(project, "src"), join(preview, ".."), join(home, "config", "skills", "chart")]) mkdirSync(dir, { recursive: true });
  for (const file of [join(bot, "memory.md"), join(bot, "archive", "2026-12.md"), join(bot, "worktrees", "w1", "a.ts"), join(project, "src", "main.ts"),
    preview, join(home, "config", "skills", "chart", "SKILL.md"), join(home, "antigravity-acp", "acp_token.json"), join(root, "secret.txt")]) writeFileSync(file, "x");
  symlinkSync(join(root, "secret.txt"), join(bot, "escape.md"));
  // agy's own copy of each MCP tool's schema (feedback 5A8193BF: its prompt sends it to <appDataDir>/mcp/<server>/<tool>.json),
  // beside the profile's sign-in and settings, which stay closed.
  const mcp = join(home, "antigravity-acp", "mcp", "botling");
  mkdirSync(mcp, { recursive: true }); mkdirSync(join(home, "antigravity-acp", "mcp-other"));
  for (const file of [join(mcp, "html_preview.json"), join(mcp, "html_render.json"), join(home, "antigravity-acp", "settings.json"),
    join(home, "antigravity-acp", "antigravity-oauth-token"), join(home, "antigravity-acp", "mcp-other", "x.json")]) writeFileSync(file, "{}");
  symlinkSync(join(home, "antigravity-acp", "acp_token.json"), join(mcp, "token.json"));
  const profile = { id: "bot-1", role: "manager" as const, folder: project };
  const scope = agyCoordinatorScope(profile, {}, home)!;
  return { root, project, bot, home, preview, mcp, scope, profile };
}

describe("the head's read scope (coordinator-scope.ts)", () => {
  it("opens its own .bot files, its preview images and its skills", () => {
    const w = world();
    for (const path of [join(w.bot, "memory.md"), join(w.bot, "archive", "2026-12.md"), w.preview, join(w.home, "config", "skills", "chart", "SKILL.md")]) {
      expect(agyReadAllowed(path, w.scope, w.project), path).toBe(true);
    }
  });

  it("opens agy's MCP tool schemas (<appDataDir>/mcp/<server>/<tool>.json), not the profile's sign-in or settings beside them", () => {
    const w = world();
    const acp = join(w.home, "antigravity-acp");
    for (const path of [join(w.mcp, "html_preview.json"), join(w.mcp, "html_render.json")]) expect(agyReadAllowed(path, w.scope, w.project), path).toBe(true);
    for (const path of [join(acp, "settings.json"), join(acp, "acp_token.json"), join(acp, "antigravity-oauth-token"), join(acp, "mcp-other", "x.json"),
      join(w.mcp, "..", "..", "acp_token.json"), join(w.mcp, "token.json"), acp]) {
      expect(agyReadAllowed(path, w.scope, w.project), path).toBe(false);
    }
  });

  it("refuses the project's code, worktrees, the profile's sign-in, a link out of .bot, a climb out, and no path at all", () => {
    const w = world();
    for (const path of [join(w.project, "src", "main.ts"), "src/main.ts", join(w.bot, "worktrees", "w1", "a.ts"), join(w.home, "antigravity-acp", "acp_token.json"),
      join(w.bot, "escape.md"), join(w.bot, "..", "src", "main.ts"), join(w.root, "secret.txt"), join(w.home, "antigravity-acp", "brain", "..", "acp_token.json")]) {
      expect(agyReadAllowed(path, w.scope, w.project), path).toBe(false);
    }
    for (const path of [undefined, null, "", "   ", 42, {}]) expect(agyReadAllowed(path, w.scope, w.project)).toBe(false);
    // Only an absolute path: a relative one or "~" would be taken as inside its own folder (agy sends absolute paths).
    for (const path of [".bot/memory.md", "memory.md", "~/.ssh/id_rsa", "~", "./.bot/memory.md"]) {
      expect(agyReadAllowed(path, w.scope, w.bot), path).toBe(false);
    }
  });

  it("a folder addDirs adds (a worktree session's project .bot) opens without its worktrees", () => {
    const w = world();
    const main = { id: "main", role: "main" as const, folder: join(w.root, "main") };
    mkdirSync(main.folder);
    const scope = agyCoordinatorScope(main, { addDirs: [w.bot] }, w.home)!;
    expect(agyReadAllowed(join(w.bot, "memory.md"), scope, main.folder)).toBe(true);
    expect(agyReadAllowed(join(w.bot, "worktrees", "w1", "a.ts"), scope, main.folder)).toBe(false);
  });

  it("is a coordinating bot's only: Maintainer and a bot that works itself (onRequest) get none", () => {
    const w = world();
    expect(agyCoordinatorScope({ ...w.profile, id: MAINTAINER_ID }, {}, w.home)).toBeNull();
    expect(agyCoordinatorScope({ ...w.profile, delegation: "onRequest" }, {}, w.home)).toBeNull();
    expect(agyCoordinatorScope({ ...w.profile, role: "main" }, {}, w.home)!.own).toBe(w.project);
  });
});

describe("the policy hook (agy-worker-policy.ts)", () => {
  const groups = (hooks: Record<string, any>) => hooks["botling-policy"].PreToolUse as { matcher: string; hooks: { command: string }[] }[];
  it("a scoped head's read_file always asks Botling: the hook prints force_ask, whatever the call", () => {
    const readGroups = groups(buildAgy15PolicyHooks({ worker: false, full: false, readScoped: true })).filter((g) => new RegExp(g.matcher).test("read_file"));
    expect(readGroups).toHaveLength(1);
    expect(readGroups[0]!.matcher).toBe("^read_file$");
    // A fixed answer: it reads no stdin (so none is written here; the call's JSON on a pipe it never reads is an EPIPE race).
    const out = execFileSync("/bin/sh", ["-c", readGroups[0]!.hooks[0]!.command], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    expect(JSON.parse(out)).toEqual({ decision: "force_ask" });
    for (const full of [false, true]) {
      expect(groups(buildAgy15PolicyHooks({ worker: false, full, readScoped: true })).some((g) => g.matcher === "^read_file$")).toBe(true);
    }
  });

  it("no scope, or a worker: no read_file hook (as before)", () => {
    for (const options of [{ worker: false, full: false }, { worker: true, full: true, readScoped: true }, { worker: false, full: true, readScoped: false }]) {
      expect(groups(buildAgy15PolicyHooks(options)).filter((g) => new RegExp(g.matcher).test("read_file"))).toEqual([]);
    }
  });
});

describe("the head's ACP profile (agy-acp-head.ts startRuntime)", () => {
  for (const scoped of [true, false]) {
    it(`${scoped ? "a scoped head writes" : "a head with no scope writes no"} read_file hook into its hooks.json`, () => {
      const w = world();
      const bin = join(w.root, "bin");
      mkdirSync(bin); writeFileSync(join(bin, "botling-agy-file-helper"), "");
      const head = new AgyAcpHead({ command: join(bin, "agy"), cwd: w.project, acpHome: w.home, sessionId: "s", resume: false, ...(scoped ? { coordinatorScope: w.scope } : {}) },
        { onItem() {}, onExit() {} });
      heads.push(head);
      // The spawn itself is forbidden here (it throws after the profile is written).
      expect(() => head.start()).toThrow(/spawning forbidden/);
      const hooks = JSON.parse(readFileSync(join(w.home, "config", "hooks.json"), "utf8"));
      expect(hooks["botling-policy"].PreToolUse.some((g: { matcher: string }) => g.matcher === "^read_file$")).toBe(scoped);
    });
  }
});

describe("the permission answer (agy-acp-protocol.ts)", () => {
  function harness(config: Partial<AgyConfig>, onReadRefused = vi.fn()) {
    const frames: any[] = [], items: any[] = [];
    const client = new AgyAcpProtocol({ command: "/Users/x/.local/bin/agy", cwd: "/owned", sessionId: "old", resume: false, ...config },
      (m) => frames.push(m), (i) => items.push(i), () => {}, { localToolEvents: true, onReadRefused });
    clients.push(client);
    const reply = (result: any) => client.receive({ jsonrpc: "2.0", id: frames.findLast((f) => f.method && f.id).id, result });
    return { client, frames, items, reply, onReadRefused };
  }
  async function inTurn(h: ReturnType<typeof harness>) {
    const turn = h.client.send("hi", "u1");
    h.reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" } });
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

  for (const full of [false, true]) {
    it(`${full ? "Full permission" : "approval mode"}: its own file and a preview are allowed without a card; anything else is refused and reported`, async () => {
      const w = world();
      const h = harness({ cwd: w.project, acpHome: w.home, bypassPermissions: full, coordinatorScope: w.scope });
      const { turn } = await inTurn(h);
      expect(ask(h, { Path: join(w.bot, "memory.md") })).toEqual({ outcome: "selected", optionId: "allow" });
      expect(ask(h, { Path: w.preview })).toEqual({ outcome: "selected", optionId: "allow" });
      expect(ask(h, { Path: join(w.mcp, "html_render.json") })).toEqual({ outcome: "selected", optionId: "allow" });
      expect(ask(h, { Path: join(w.home, "antigravity-acp", "settings.json") })).toEqual({ outcome: "selected", optionId: "deny" });
      h.onReadRefused.mockClear();
      expect(h.items.some((i) => i.kind === "permission")).toBe(false);
      expect(ask(h, { Path: join(w.project, "src", "main.ts") })).toEqual({ outcome: "selected", optionId: "deny" });
      expect(h.onReadRefused).toHaveBeenCalledExactlyOnceWith(join(w.project, "src", "main.ts"), 0);
      // No path (or not a string) is refused too.
      expect(ask(h, {})).toEqual({ outcome: "selected", optionId: "deny" });
      expect(ask(h, { Path: ["/x"] })).toEqual({ outcome: "selected", optionId: "deny" });
      expect(h.items.some((i) => i.kind === "permission")).toBe(false);
      h.client.receive({ jsonrpc: "2.0", id: h.frames.findLast((f) => f.method === "session/prompt").id, result: { stopReason: "end_turn" } });
      await turn;
    });
  }

  it("a head with no scope (Maintainer) and a worker answer read_file as before", async () => {
    const w = world();
    const h = harness({ cwd: w.project, acpHome: w.home, bypassPermissions: false });
    const { turn } = await inTurn(h);
    expect(ask(h, { Path: join(w.project, "src", "main.ts") })).toBeUndefined(); // a card for the user, as before
    expect(h.items.some((i) => i.kind === "permission")).toBe(true);
    expect(h.onReadRefused).not.toHaveBeenCalled();
    h.client.receive({ jsonrpc: "2.0", id: h.frames.findLast((f) => f.method === "session/prompt").id, result: { stopReason: "end_turn" } });
    await turn;
    const wk = harness({ cwd: w.project, acpHome: w.home, bypassPermissions: true, worker: true, coordinatorScope: w.scope });
    const { turn: done } = await inTurn(wk);
    expect(ask(wk, { Path: join(w.project, "src", "main.ts") })).toEqual({ outcome: "selected", optionId: "allow" });
    expect(wk.onReadRefused).not.toHaveBeenCalled();
    wk.client.receive({ jsonrpc: "2.0", id: wk.frames.findLast((f) => f.method === "session/prompt").id, result: { stopReason: "end_turn" } });
    await done;
  });
});

describe("a refused read does not end the head's turn silently (agy-acp-head.ts)", () => {
  async function setup(scope: CoordinatorScope) {
    const dir = mkdtempSync(join(tmpdir(), "agy-read-head-")), cwd = join(dir, "workspace"), home = join(dir, "profile");
    dirs.push(dir); mkdirSync(cwd); mkdirSync(home);
    const items: any[] = [], prompts: string[] = [];
    const head = new AgyAcpHead({ command: "/never-spawned", cwd, acpHome: home, sessionId: "owner", resume: false, canStartReport: () => true, coordinatorScope: scope },
      { onItem(item: any) { items.push(item); }, onExit() {} });
    heads.push(head);
    await (head as any).connectTools(cwd, home);
    let pending: ((ok: boolean) => void) | undefined;
    // As AgyAcpProtocol: its items go through the head's protocolItem.
    const end = (text = "", ok = true) => { const r = pending; pending = undefined; if (!r) return;
      (head as any).protocolItem({ kind: "result", ok, how: ok ? "normal" : "error", text, error: ok ? "" : "boom", subtype: ok ? "end_turn" : "error" }); r(ok); };
    (head as any).protocol = { send: (text: string) => { prompts.push(text); return new Promise<boolean>((r) => { pending = r; }); }, interrupt() {}, close() {} };
    return { head, items, prompts, refused: (path: string, said?: number) => (head as any).readRefused(path, said),
      end: async (text?: string, ok?: boolean) => { end(text, ok); await settle(); } };
  }

  it("the turn agy ended on the refusal is sent again, once, saying why and to hand the file to a worker; one result reaches the app", async () => {
    const w = world();
    const h = await setup(w.scope);
    h.head.send("read src/main.ts and tell me", "u1"); await settle();
    h.refused(join(w.project, "src", "main.ts"));
    await h.end();
    expect(h.items.filter((i) => i.kind === "result")).toHaveLength(0);
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).toContain(JSON.stringify(join(w.project, "src", "main.ts")));
    expect(h.prompts[1]).toContain(w.scope.own);
    expect(h.prompts[1]).toMatch(/app_handoff/);
    expect(h.prompts[1]).not.toContain("read src/main.ts and tell me");
    await h.end("I asked a worker to read it.");
    expect(h.items.filter((i) => i.kind === "result")).toEqual([expect.objectContaining({ text: "I asked a worker to read it." })]);
    expect(h.prompts).toHaveLength(2);
  });

  it("a turn that still replied after the refusal is not sent again", async () => {
    const w = world();
    const h = await setup(w.scope);
    h.head.send("hi", "u1"); await settle();
    h.refused(join(w.project, "src", "main.ts"));
    await h.end("Here is my answer anyway.");
    expect(h.prompts).toHaveLength(1);
    expect(h.items.filter((i) => i.kind === "result")).toEqual([expect.objectContaining({ text: "Here is my answer anyway." })]);
  });

  it("words said before the refusal (\"let me look at …\") are no reply: the turn is still sent again", async () => {
    const w = world();
    const h = await setup(w.scope);
    h.head.send("what is in src/main.ts?", "u1"); await settle();
    const opener = "Let me look at src/main.ts.";
    h.refused(join(w.project, "src", "main.ts"), opener.length);
    await h.end(opener);
    expect(h.prompts).toHaveLength(2);
    expect(h.items.filter((i) => i.kind === "result")).toHaveLength(0);
    await h.end("A worker is reading it.");
    expect(h.items.filter((i) => i.kind === "result")).toEqual([expect.objectContaining({ text: "A worker is reading it." })]);
  });

  it("words after the refusal are its reply: not sent again", async () => {
    const w = world();
    const h = await setup(w.scope);
    h.head.send("hi", "u1"); await settle();
    const opener = "Let me look.";
    h.refused(join(w.project, "src", "main.ts"), opener.length);
    await h.end(`${opener} I cannot open it; a worker will.`);
    expect(h.prompts).toHaveLength(1);
    expect(h.items.filter((i) => i.kind === "result")).toHaveLength(1);
  });

  it("a turn that failed after the refusal is its end, not sent again", async () => {
    const w = world();
    const h = await setup(w.scope);
    h.head.send("hi", "u1"); await settle();
    h.refused(join(w.project, "src", "main.ts"));
    await h.end("", false);
    expect(h.prompts).toHaveLength(1);
    expect(h.items.filter((i) => i.kind === "result")).toEqual([expect.objectContaining({ ok: false })]);
  });

  it("refused again and again: at most two resends a turn, then its end is the turn's end", async () => {
    const w = world();
    const h = await setup(w.scope);
    h.head.send("hi", "u1"); await settle();
    for (let i = 0; i < 3; i++) { h.refused(join(w.project, "src", `f${i}.ts`)); await h.end(); }
    expect(h.prompts).toHaveLength(3);
    expect(h.items.filter((i) => i.kind === "result")).toHaveLength(1);
    // The next turn may be sent again too.
    h.head.send("again", "u2"); await settle();
    h.refused(join(w.project, "src", "g.ts")); await h.end();
    expect(h.prompts).toHaveLength(5);
  });

  it("a refusal outside a turn (or after Stop) sends nothing, and the next turn does not carry it", async () => {
    const w = world();
    const h = await setup(w.scope);
    h.refused(join(w.project, "src", "main.ts"));
    await settle();
    expect(h.prompts).toHaveLength(0);
    h.head.send("hi", "u1"); await settle();
    await h.end();
    expect(h.prompts).toHaveLength(1);
    expect(h.items.filter((i) => i.kind === "result")).toHaveLength(1);
  });
});

describe("end to end through the real protocol (agy-acp-head.ts startRuntime wiring)", () => {
  /** A head on a stand-in agy (its pipes): it answers the start-up requests and holds each prompt for the test. */
  async function standIn() {
    const w = world();
    const bin = join(w.root, "bin");
    mkdirSync(bin); writeFileSync(join(bin, "botling-agy-file-helper"), "");
    // A stand-in agy on the head's pipes: it answers the start-up requests and holds each prompt for the test.
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const tree = { spawn: () => ({ pid: 4242, child, gone: () => true,
      terminate: async () => { queueMicrotask(() => { child.emit("exit", 0, null); child.emit("close", 0, null); }); return { killed: [], forced: false }; } }) };
    const frames: any[] = [], prompts: any[] = [], items: any[] = [];
    const out = (m: unknown) => child.stdout.write(JSON.stringify(m) + "\n");
    let buf = "";
    child.stdin.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      for (let n = buf.indexOf("\n"); n >= 0; n = buf.indexOf("\n")) {
        const line = buf.slice(0, n); buf = buf.slice(n + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line); frames.push(m);
        if (m.method === undefined || m.id === undefined) continue;
        if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.5.32" } } });
        else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s" } });
        else if (m.method === "session/prompt") prompts.push(m);
        else out({ jsonrpc: "2.0", id: m.id, result: { configOptions: [{ id: "mode", currentValue: "default" }] } });
      }
    });
    const head = new AgyAcpHead({ command: join(bin, "agy"), cwd: w.project, acpHome: w.home, sessionId: "s0", resume: false, coordinatorScope: w.scope },
      { onItem(item: any) { items.push(item); }, onExit() {} }, tree as any);
    heads.push(head);
    head.start();
    child.emit("spawn");
    return { w, out, frames, prompts, items, head };
  }
  const text = (prompt: any) => (prompt.params.prompt as { type: string; text?: string }[]).filter((b) => b.type === "text").map((b) => b.text).join("\n");

  it("agy asks to read a file outside the scope: Botling denies it and sends the turn again saying why; one result", async () => {
    const { w, out, frames, prompts, items, head } = await standIn();
    head.send("what is in src/main.ts?", "u1");
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const outside = join(w.project, "src", "main.ts");
    // It says what it will do first: those words are no reply to the user.
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look at src/main.ts." } } } });
    await vi.waitFor(() => expect(items.some((i) => i.kind === "delta")).toBe(true));
    out({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "s",
      toolCall: { sessionUpdate: "tool_call", toolCallId: "c1", name: "read_file", kind: "read", status: "pending", rawInput: { Path: outside } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    await vi.waitFor(() => expect(frames.find((f) => f.id === 900 && f.result)?.result.outcome).toEqual({ outcome: "selected", optionId: "deny" }));
    // agy ends the turn on the refusal, with no reply.
    out({ jsonrpc: "2.0", id: prompts[0].id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(text(prompts[1])).toContain(JSON.stringify(outside));
    expect(text(prompts[1])).toMatch(/app_handoff/);
    expect(items.filter((i) => i.kind === "result")).toHaveLength(0);
    out({ jsonrpc: "2.0", id: prompts[1].id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(items.filter((i) => i.kind === "result")).toHaveLength(1));
  });

  // The 2026-12-19 21:37 turn (agy 1.5, its transcript steps 3112-3116): four tools in one step, an MCP call that errored and
  // the refused read both marked failed, then end_turn with no word. That silent end after failed tools is ok: false
  // ("Antigravity stopped: tool_failed"), yet it is the refusal's end: the turn is sent again, and the read stays refused.
  it("agy marks the refused read (and another tool) failed and ends silently: still sent again, no tool_failed result", async () => {
    const { w, out, frames, prompts, items, head } = await standIn();
    head.send("how did the weekly quota change?", "u1");
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    const update = (u: object) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: u } });
    update({ sessionUpdate: "tool_call", toolCallId: "m1", name: "call_mcp_tool", kind: "other", status: "pending", title: "app_archive_search",
      rawInput: { ServerName: "botling", ToolName: "app_archive_search", Arguments: { query: "x" } } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "m1", status: "failed", rawOutput: "Unknown parameter query" });
    const outside = join(w.root, "Library", "Application Support", "Botling 3", "server", "quota-history.json");
    out({ jsonrpc: "2.0", id: 901, method: "session/request_permission", params: { sessionId: "s",
      toolCall: { sessionUpdate: "tool_call", toolCallId: "c1", name: "read_file", kind: "read", status: "pending", rawInput: { Path: outside } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    await vi.waitFor(() => expect(frames.find((f) => f.id === 901 && f.result)?.result.outcome).toEqual({ outcome: "selected", optionId: "deny" }));
    update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", rawOutput: "user denied permission for read_file" });
    await vi.waitFor(() => expect(items.some((i) => i.kind === "toolResult" && i.id === "c1" && i.failed)).toBe(true));
    out({ jsonrpc: "2.0", id: prompts[0].id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(text(prompts[1])).toContain(JSON.stringify(outside));
    expect(items.filter((i) => i.kind === "result")).toHaveLength(0);
    // The resent turn reads it again: still refused.
    out({ jsonrpc: "2.0", id: 902, method: "session/request_permission", params: { sessionId: "s",
      toolCall: { sessionUpdate: "tool_call", toolCallId: "c2", name: "read_file", kind: "read", status: "pending", rawInput: { Path: outside } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    await vi.waitFor(() => expect(frames.find((f) => f.id === 902 && f.result)?.result.outcome).toEqual({ outcome: "selected", optionId: "deny" }));
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I cannot open that file; a worker will." } });
    out({ jsonrpc: "2.0", id: prompts[1].id, result: { stopReason: "end_turn" } });
    await vi.waitFor(() => expect(items.filter((i) => i.kind === "result")).toHaveLength(1));
    expect(items.find((i) => i.kind === "result")).toEqual(expect.objectContaining({ ok: true, text: expect.stringContaining("a worker will") }));
  });
});
