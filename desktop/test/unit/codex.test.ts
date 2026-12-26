import { HtmlPreviewOutput } from "../../src/core/app-tools/html-preview";
// The Codex head's protocol (agent/codex.ts), replayed with lines real `codex app-server`
// (codex-cli 0.163.0) wrote — test/fixtures/codex-recordings.json, taken from the Swift app's
// CodexRecordings.swift — and with app-managed worker exchanges built the same way.
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CodexHead, CodexSession, CodexThreads, handbackFallback, MANAGED_TOOL_SIGNATURE, type CodexConfig, type CodexOutput } from "../../src/core/agent/codex";
import { INTERRUPTED_REPORT, NO_REPORT, WorkerCore } from "../../src/core/worker-core";
import { Bot } from "../../src/core/bot";
import type { ManagedProcess } from "../../src/core/process/tree";
import { ProcessLedger } from "../../src/core/process/ledger";
import { mainProfile } from "../../src/core/store/workspace";
import { desktop, tempDir } from "../helpers";

const recordings: Record<string, string[]> = JSON.parse(readFileSync(join(desktop, "test", "fixtures", "codex-recordings.json"), "utf8"));

const config = (change: Partial<CodexConfig> = {}): CodexConfig => ({
  cwd: "/tmp/bot", instructions: "You are a test bot.", workerInstructions: "You are a worker.", resumeThread: null,
  model: null, workerModel: null, effort: null, restoredWorkers: [], ...change,
});

class Out {
  constructor(readonly all: CodexOutput[]) {}
  get writes() { return this.all.filter((o) => o.kind === "write").map((o) => (o as { value: any }).value); }
  get methods() { return this.writes.map((w) => w.method ?? "(answer)"); }
  params(method: string) { return this.writes.find((w) => w.method === method)?.params; }
  get items() { return this.all.filter((o) => o.kind === "item").map((o) => (o as { item: any }).item); }
  of(kind: string) { return this.items.filter((i) => i.kind === kind); }
  get results() { return this.of("result").map((r) => ({ ok: r.ok, text: r.ok ? r.text : r.error })); }
  get closed() { return this.all.some((o) => o.kind === "close"); }
}

function replay(session: CodexSession, lines: string[]): Out {
  return new Out(lines.flatMap((line) => session.receive(line)));
}

describe("Codex head: one coordinator thread", () => {
  it("starts a thread with the app's own approval, sandbox and coordinator settings, then the first message", () => {
    const session = new CodexSession(config({ effort: "high" }));
    const first = new Out(session.start());
    expect(first.methods).toEqual(["initialize"]);
    expect(new Out(session.send("Reply with the single word: hello")).writes).toEqual([]);
    const out = replay(session, recordings.helloAndApproval!.slice(0, 2));
    expect(out.methods).toEqual(["initialized", "thread/start", "turn/start"]);
    const thread = out.params("thread/start");
    expect(thread).toMatchObject({ cwd: "/tmp/bot", approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write", developerInstructions: "You are a test bot.", environments: [] });
    expect(thread.config).toEqual({ "features.multi_agent": false, "agents.enabled": false, "features.shell_tool": false, web_search: "disabled", "auto_review.extra_policy": expect.any(String) });
    expect(thread.dynamicTools.map((t: { name: string }) => t.name)).toEqual(["app_read", "app_archive_search", "app_routines", "app_monitor_start", "app_monitor_status", "app_monitor_cancel", "app_handoff", "app_send_message", "app_task_checkpoint", "app_list_models", "app_worker_default", "app_component_usage", "app_tickets", "app_browser_tabs", "app_browser_open", "app_browser_requests", "app_browser_extract", "app_note_outline", "app_note_read", "app_note_search", "app_note_edit", "app_note_insert", "app_note_delete", "app_note_move", "app_note_split", "app_note_merge", "app_note_branch", "html_render", "html_preview"]);
    expect(out.all.find((o) => o.kind === "thread")).toEqual({ kind: "thread", id: "01a1640c-e2db-7742-998a-553a14d4336f" });
    expect(out.params("turn/start")).toMatchObject({ input: [{ type: "text", text: "Reply with the single word: hello" }], effort: "high" });
  });

  it("gives the app-server the plugins' skill folders before the first thread, and starts it whatever the answer", () => {
    const session = new CodexSession(config({ skillRoots: ["/data/plugin-guides/botling.note/skills"] }));
    session.start();
    session.send("hi");
    const [init] = recordings.helloAndApproval!;
    const first = new Out(session.receive(init!));
    expect(first.methods).toEqual(["initialized", "skills/extraRoots/set"]);
    expect(first.params("skills/extraRoots/set")).toEqual({ extraRoots: ["/data/plugin-guides/botling.note/skills"] });
    const id = first.writes.find((w) => w.method === "skills/extraRoots/set").id;
    expect(new Out(session.receive(JSON.stringify({ id, result: {} }))).methods).toEqual(["thread/start"]);
    // An older Codex that does not know the method: the thread still starts (without the skills).
    const old = new CodexSession(config({ skillRoots: ["/x"] }));
    old.start();
    const refused = new Out(old.receive(init!)).writes.find((w) => w.method === "skills/extraRoots/set").id;
    expect(new Out(old.receive(JSON.stringify({ id: refused, error: { code: -32601, message: "unknown method" } }))).methods).toEqual(["thread/start"]);
    // No folders: nothing asked.
    const plain = new CodexSession(config({ skillRoots: [] }));
    plain.start();
    expect(new Out(plain.receive(init!)).methods).toEqual(["initialized", "thread/start"]);
  });

  it("prefers an enabled native hillclimb skill while keeping the other shared and plugin skills", () => {
    const home = tempDir("codex-native-skills");
    const common = join(home, "common-skills");
    const bundled = join(common, "crazy-scientist-hillclimb");
    const other = join(home, "other-shared");
    for (const folder of [bundled, other]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "SKILL.md"), "test skill");
    }
    const linked = join(common, "ego-browser");
    symlinkSync(other, linked, "dir");
    const siblingWithoutSkill = join(common, "empty-folder");
    mkdirSync(siblingWithoutSkill);
    const plugin = join(home, "plugin", "skills");
    const roots = [plugin, common];
    const native = { name: "crazy-scientist-hillclimb", scope: "user", enabled: true };
    const session = new CodexSession(config({ skillRoots: roots }));
    session.start();
    const first = new Out(session.receive(recordings.helloAndApproval![0]!));
    expect(first.methods).toEqual(["initialized", "skills/list"]);
    expect(first.params("skills/list")).toEqual({ cwds: ["/tmp/bot"] });
    const id = first.writes.find(w => w.method === "skills/list").id;
    const filtered = new Out(session.receive(JSON.stringify({ id, result: { data: [{ skills: [native, { ...native, name: "ego-browser" }] }] } })));
    expect(filtered.methods).toEqual(["skills/extraRoots/set"]);
    expect(filtered.params("skills/extraRoots/set")).toEqual({ extraRoots: [plugin, linked, siblingWithoutSkill] });
    expect(new Out(session.receive(JSON.stringify({ id: filtered.writes[0].id, result: {} }))).methods).toEqual(["thread/start"]);
    for (const response of [
      { result: { data: [{ skills: [] }] } },
      { result: { data: [{ skills: [{ ...native, enabled: false }, { ...native, scope: "repo" }] }] } },
      { error: { code: -32601, message: "unknown method" }, result: { data: [{ skills: [native] }] } },
    ]) {
      const fallback = new CodexSession(config({ skillRoots: roots }));
      fallback.start();
      const listing = new Out(fallback.receive(recordings.helloAndApproval![0]!));
      const mounted = new Out(fallback.receive(JSON.stringify({ id: listing.writes[1].id, ...response })));
      expect(mounted.params("skills/extraRoots/set")).toEqual({ extraRoots: roots });
    }
  });

  it("mounts a common root without Hillclimb without querying native skills", () => {
    const root = join(tempDir("codex-plain-common"), "common-skills");
    mkdirSync(join(root, "ego-browser"), { recursive: true });
    writeFileSync(join(root, "ego-browser", "SKILL.md"), "test");
    const session = new CodexSession(config({ skillRoots: [root] }));
    session.start();
    const init = new Out(session.receive(recordings.helloAndApproval![0]!));
    expect(init.methods).toEqual(["initialized", "skills/extraRoots/set"]);
    expect(init.params("skills/extraRoots/set")).toEqual({ extraRoots: [root] });
  });

  it("its other folders are writable roots of the workspace sandbox, as in 1.x; none adds nothing", () => {
    const session = new CodexSession(config({ writableRoots: ["/tmp/other/.bot", "/tmp/shared"] }));
    session.start();
    session.send("hi");
    const thread = replay(session, recordings.helloAndApproval!.slice(0, 2)).params("thread/start");
    expect(thread).toMatchObject({ sandbox: "workspace-write", config: { "features.shell_tool": false, sandbox_workspace_write: { writable_roots: ["/tmp/other/.bot", "/tmp/shared"] } } });
    const plain = new CodexSession(config());
    plain.start();
    plain.send("hi");
    expect(replay(plain, recordings.helloAndApproval!.slice(0, 2)).params("thread/start").config.sandbox_workspace_write).toBeUndefined();
  });

  it("ends a turn with its final answer; a command that needs approval asks, and the answer goes back", () => {
    const session = new CodexSession(config());
    session.start();
    session.send("Reply with the single word: hello");
    session.send("Run the shell command: echo hi > note.txt");
    const lines = recordings.helloAndApproval!;
    const ask = lines.findIndex((line) => line.includes("requestApproval"));
    const asked = replay(session, lines.slice(0, ask + 1));
    expect(asked.results).toEqual([{ ok: true, text: "hello" }]);
    expect(asked.of("stepText")).toEqual([{ kind: "stepText", text: "I’ll run it with the required approval request." }]);
    expect(asked.of("toolUse")).toMatchObject([{ tool: "Bash", title: "Run echo hi > note.txt", detail: "echo hi > note.txt" }]);
    const [permission] = asked.of("permission");
    expect(permission).toMatchObject({ requestId: expect.stringMatching(/^codex-approval:/), tool: "Bash" });
    expect(permission.summary.startsWith("/bin/zsh -lc 'echo hi > note.txt'\n\nAllow writing hi")).toBe(true);
    const answer = new Out(session.answer(permission.requestId, true));
    expect(answer.writes).toEqual([{ jsonrpc: "2.0", id: 0, result: { decision: "accept" } }]);
    const rest = replay(session, lines.slice(ask + 1));
    expect(rest.of("permissionCancelled")).toEqual([]);
    expect(rest.of("toolResult")).toMatchObject([{ failed: false }]);
    expect(rest.results).toEqual([{ ok: true, text: "Wrote `hi` to `note.txt`." }]);
  });

  it("a question Codex stops waiting for is taken back, and a late answer goes nowhere", () => {
    const session = new CodexSession(config());
    session.start();
    session.send("Reply with the single word: hello");
    session.send("Run it");
    const lines = recordings.helloAndApproval!;
    const ask = lines.findIndex((line) => line.includes("requestApproval"));
    const [permission] = replay(session, lines.slice(0, ask + 1)).of("permission");
    const resolved = replay(session, [lines.find((line) => line.includes("serverRequest/resolved"))!]);
    expect(resolved.of("permissionCancelled")).toEqual([{ kind: "permissionCancelled", requestId: permission.requestId }]);
    expect(new Out(session.answer(permission.requestId, true)).writes).toEqual([]);
  });

  it("a refusal's reason joins the turn as an app note", () => {
    const session = new CodexSession(config());
    session.start();
    session.send("Reply with the single word: hello");
    session.send("Run it");
    const lines = recordings.helloAndApproval!;
    const [permission] = replay(session, lines.slice(0, lines.findIndex((line) => line.includes("requestApproval")) + 1)).of("permission");
    const answer = new Out(session.answer(permission.requestId, false, "The user did not allow it."));
    expect(answer.writes[0]).toEqual({ jsonrpc: "2.0", id: 0, result: { decision: "decline" } });
    expect(answer.params("turn/steer")).toMatchObject({ input: [{ type: "text", text: "(App: The user did not allow it.)" }] });
  });

  it("a patch is a Write step; steering joins the turn; interrupt ends it with a hidden error", () => {
    const session = new CodexSession(config());
    session.start();
    session.send("Create a.txt");
    session.send("first");
    const lines = recordings.editSteerInterrupt!;
    const one = replay(session, lines.slice(0, 29));
    expect(one.of("toolUse")).toMatchObject([{ tool: "Write", title: "Write a.txt", detail: "/tmp/bot/a.txt" }]);
    expect(one.of("toolResult")).toMatchObject([{ output: "x\n", failed: false }]);
    expect(one.results).toEqual([{ ok: true, text: "done" }]);
    expect(one.methods).toEqual(["initialized", "thread/start", "turn/start", "turn/start"]);
    const two = replay(session, lines.slice(29, 45));
    expect(two.results).toEqual([]);
    const steer = session.steer("second");
    expect(steer.joined).toBe(true);
    expect(new Out(steer.out).params("turn/steer")).toMatchObject({ expectedTurnId: "01a1640e-5237-70d3-8f42-e248278ed135" });
    expect(replay(session, lines.slice(45, 60)).results).toEqual([{ ok: true, text: "first second" }]);
    expect(new Out(session.send("sleep 30")).methods).toEqual(["turn/start"]);
    replay(session, lines.slice(60, 76));
    const interrupt = new Out(session.interrupt());
    expect(interrupt.params("turn/interrupt")).toMatchObject({ turnId: "01a1640e-79ed-76f2-8886-2d3a444d1fd6" });
    expect(new Out(session.interrupt()).writes).toEqual([]);
    expect(replay(session, lines.slice(76)).results).toEqual([{ ok: false, text: "" }]);
    expect(session.steer("nothing runs").joined).toBe(false);
  });

  it("an interrupt asked before the turn has an id goes once it has one", () => {
    const session = new CodexSession(config());
    session.start();
    session.send("Reply with the single word: hello");
    replay(session, recordings.helloAndApproval!.slice(0, 2));
    expect(new Out(session.interrupt()).writes).toEqual([]);
    expect(replay(session, recordings.helloAndApproval!.slice(2, 3)).methods).toEqual(["turn/interrupt"]);
  });

  it("finish waits for the turn, then closes; idle, at once", () => {
    const session = new CodexSession(config());
    session.start();
    session.send("Reply with the single word: hello");
    const lines = recordings.helloAndApproval!;
    replay(session, lines.slice(0, 3));
    expect(new Out(session.finish()).closed).toBe(false);
    const end = lines.findIndex((line) => line.includes("turn/completed"));
    const out = replay(session, lines.slice(3, end + 1));
    expect(out.closed).toBe(true);
    expect(out.results).toEqual([{ ok: true, text: "hello" }]);
    const idle = new CodexSession(config());
    idle.start();
    replay(idle, lines.slice(0, 2));
    expect(new Out(idle.finish()).closed).toBe(true);
  });

  it("resuming goes on in the same thread, with the coordinator's instructions appended first", () => {
    const session = new CodexSession(config({ resumeThread: "01a1640e-307d-76b3-ac16-5e7333057ab0" }));
    session.start();
    session.send("What did you write?");
    const lines = recordings.resumed!;
    const out = replay(session, lines.slice(0, 3));
    expect(out.methods).toEqual(["initialized", "thread/resume", "thread/inject_items"]);
    expect(out.params("thread/resume")).toMatchObject({ threadId: "01a1640e-307d-76b3-ac16-5e7333057ab0", excludeTurns: true });
    expect(out.params("thread/resume").dynamicTools).toBeUndefined();
    expect(out.params("thread/inject_items").items[0].content[0].text).toBe("You are a test bot.");
    expect(new Out(session.receive(JSON.stringify({ id: 3, result: {} }))).methods).toEqual(["turn/start"]);
  });

  it("a thread that cannot start fails the head with Codex's words", () => {
    const session = new CodexSession(config());
    session.start();
    session.receive(recordings.helloAndApproval![0]!);
    expect(session.receive(JSON.stringify({ id: 2, error: { code: -1, message: "no rollout found" } }))).toEqual([{ kind: "failed", message: "no rollout found" }]);
  });
});

// ---------------------------------------------------------------------------------------------
// App-managed workers

const COORD = "coord-thread";
const ready = (session: CodexSession) => {
  session.start();
  session.receive(JSON.stringify({ id: 1, result: {} }));
  return session.receive(JSON.stringify({ id: 2, result: { thread: { id: COORD } } }));
};
let serverId = 100;
const toolCall = (tool: string, args: unknown, turn = "t1") => JSON.stringify({ method: "item/tool/call", id: ++serverId, params: { threadId: COORD, turnId: turn, callId: `call-${serverId}`, tool, arguments: args } });
const note = (method: string, params: unknown) => JSON.stringify({ method, params });
const agent = (thread: string, turn: string, text: string, phase = "final_answer") => note("item/completed", { threadId: thread, turnId: turn, item: { type: "agentMessage", id: `m-${text.length}-${phase}`, text, phase } });
const receipt = (out: Out) => JSON.parse(out.writes[0].result.contentItems[0].text);

it.each(["html_render", "html_preview"])("routes %s only from the active, uninterrupted coordinator thread", async tool => {
  const session = new CodexSession(config());
  const args = { requestId: "chart", title: "Chart", html: "<svg></svg>" };
  function render(threadId = COORD) {
    const call = JSON.parse(toolCall(tool, args));
    call.params.threadId = threadId;
    return new Out(session.receive(JSON.stringify(call)));
  }
  function refused(out: Out) {
    expect(out.writes[0]?.result).toMatchObject({ success: false });
    expect(receipt(out)).toMatchObject({ error: expect.stringMatching(/current coordinator reply/i) });
    expect(out.all.some(item => item.kind === "browser")).toBe(false);
  }
  try {
    ready(session);
    session.send("Plot the counts");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    expect(render().all).toContainEqual(expect.objectContaining({ kind: "browser", tool }));
    refused(render("another-thread"));
    session.interrupt();
    refused(render());
  } finally { await session.core.close(); }
});

describe("Codex coordinator threads", () => {
  function projectHead(threads: CodexThreads, sessionId: string, resume: boolean, strictResume = false,
    browser?: ConstructorParameters<typeof CodexHead>[0]["browser"]) {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const stdio: ManagedProcess["child"]["stdio"] = [stdin, stdout, stderr, undefined, undefined];
    const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio });
    const calls: { id: number; method: string; params: Record<string, unknown>; result?: unknown }[] = [];
    child.stdin.on("data", data => calls.push(JSON.parse(String(data))));
    const onItem = vi.fn();
    const head = new CodexHead({
      command: process.execPath, cwd: threads.folder, threads, sessionId, resume, strictResume,
      instructions: "Coordinate", workerInstructions: "Work", browser,
    }, { onItem, onExit: vi.fn() }, {
      platform: process.platform, verified: true,
      spawn: () => ({
        child, pid: 0,
        terminate: async () => { child.emit("close", 0, null); return { killed: [], forced: false }; },
      }),
    });
    const reply = (id: number, result: object) => child.stdout.write(JSON.stringify({ id, result }) + "\n");
    return { head, calls, reply, onItem, receive: (line: string) => child.stdout.write(line + "\n") };
  }

  it.each([
    { strictResume: false, stamp: "standard" }, { strictResume: true, stamp: "standard" },
    { strictResume: false, stamp: "pre-read" }, { strictResume: true, stamp: "pre-read" },
  ])("resumes the original coordinator thread and preserves its inventory stamp (%j)", async ({ strictResume, stamp }) => {
    const threads = new CodexThreads(tempDir("codex-coordinator-threads"));
    const sessionId = "6a0b0000-0000-4000-8000-0000000000aa";
    const original = "original-coordinator-thread";
    const path = join(threads.folder, `${sessionId}.managed`);
    threads.save(original, sessionId);
    if (stamp === "pre-read") {
      const tools = JSON.stringify(JSON.parse(MANAGED_TOOL_SIGNATURE).filter((tool: { name: string }) => tool.name !== "app_read"));
      writeFileSync(path, JSON.stringify({ thread: original, tools }));
    } else threads.markManaged(original, sessionId);
    const saved = readFileSync(path, "utf8");
    expect(threads.isManaged(sessionId, original)).toBe(true);
    const { head, calls, reply, onItem } = projectHead(threads, sessionId, true, strictResume);
    try {
      head.start();
      reply(calls[0]!.id, {});
      const resume = calls.find(call => call.method === "thread/resume");
      expect(resume?.params.threadId).toBe(original);
      expect(resume?.params).not.toHaveProperty("dynamicTools");
      reply(resume!.id, { thread: { id: original } });
      reply(calls.at(-1)!.id, {});
      expect(onItem).toHaveBeenCalledWith({ kind: "init", sessionId });
      expect(calls.some(call => call.method === "thread/start")).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(saved);
    } finally { await head.terminate(); }
  });

  it("sends a native inputImage in an html_preview dynamic tool response", async () => {
    const png = Buffer.from("PNG fixture");
    const threads = new CodexThreads(tempDir("chart-preview-threads"));
    const { head, calls, reply, receive } = projectHead(threads, "6a0b0000-0000-4000-8000-0000000000aa", false, false,
      async () => new HtmlPreviewOutput(
        { png, contentHeight: 382, screenshotHeight: 382 }, { console: [], pageErrors: [], blockedRequests: 0 },
      ));
    try {
      head.start();
      reply(calls[0]!.id, {});
      reply(calls.find(call => call.method === "thread/start")!.id, { thread: { id: COORD } });
      head.send("Preview the chart");
      reply(calls.find(call => call.method === "turn/start")!.id, { turn: { id: "t1" } });
      const request = toolCall("html_preview", { html: "<p>Chart</p>" });
      receive(request);
      await expect.poll(() => calls.find(call => call.id === JSON.parse(request).id)?.result).toMatchObject({
        success: true,
        contentItems: [
          { type: "inputText", text: expect.stringContaining('"contentHeight":382') },
          { type: "inputImage", imageUrl: `data:image/png;base64,${png.toString("base64")}` },
        ],
      });
    } finally { await head.terminate(); }
  });

  it("starts a new coordinator thread over one stamped with the removed project Workflow tools, and keeps the old id", async () => {
    const threads = new CodexThreads(tempDir("codex-old-workflow-stamp"));
    const sessionId = "6a0b0000-0000-4000-8000-0000000000aa";
    const original = "original-project-thread";
    threads.save(original, sessionId);
    const tools = JSON.stringify([...JSON.parse(MANAGED_TOOL_SIGNATURE), { type: "function", name: "app_workflow_start" }]);
    writeFileSync(join(threads.folder, `${sessionId}.managed`), JSON.stringify({ thread: original, tools }));
    expect(threads.isManaged(sessionId, original)).toBe(false);
    const { head, calls, reply } = projectHead(threads, sessionId, true);
    try {
      head.start();
      reply(calls[0]!.id, {});
      expect(calls.some(call => call.method === "thread/resume")).toBe(false);
      const start = calls.find(call => call.method === "thread/start");
      expect(start?.params.dynamicTools).not.toContainEqual(expect.objectContaining({ name: "app_workflow_start" }));
      reply(start!.id, { thread: { id: COORD } });
      expect(threads.thread(sessionId)).toBe(COORD);
      expect(readFileSync(join(threads.folder, `${sessionId}.previous-threads`), "utf8").split("\n")).toContain(original);
    } finally { await head.terminate(); }
  });

  it("records the actual inventory when a new coordinator thread starts", async () => {
    const threads = new CodexThreads(tempDir("codex-coordinator-stamp"));
    const sessionId = "6a0b0000-0000-4000-8000-0000000000aa";
    const { head, calls, reply } = projectHead(threads, sessionId, false);
    try {
      head.start();
      reply(calls[0]!.id, {});
      const start = calls.find(call => call.method === "thread/start");
      expect(start?.params.dynamicTools).not.toContainEqual(expect.objectContaining({ name: "app_workflow_start" }));
      reply(start!.id, { thread: { id: COORD } });
      expect(threads.thread(sessionId)).toBe(COORD);
      expect(threads.isManaged(sessionId, COORD)).toBe(true);
      expect(JSON.parse(readFileSync(join(threads.folder, `${sessionId}.managed`), "utf8")).tools).toBe(JSON.stringify(start!.params.dynamicTools));
    } finally { await head.terminate(); }
  });
});

describe("Codex head: app_read", () => {
  function fixture() {
    const parent = tempDir("codex-app-read");
    const cwd = join(parent, "bot");
    const outside = join(parent, "bot-sibling");
    mkdirSync(cwd);
    mkdirSync(outside);
    const session = new CodexSession(config({ cwd, writableRoots: [outside] }));
    ready(session);
    session.send("Inspect the workspace");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    function read(args: unknown, change: Record<string, unknown> = {}) {
      const call = JSON.parse(toolCall("app_read", args));
      Object.assign(call.params, change);
      const result = new Out(session.receive(JSON.stringify(call))).writes[0].result;
      return { success: result.success, payload: JSON.parse(result.contentItems[0].text) };
    }
    return { cwd, outside, read };
  }

  // The 2026-12-17 .bot-only read scope was reverted on 2026-12-19 (the user: "直接撤回 12-17 全部硬擋，只留 prompt 提醒"):
  // a project head's app_read reads its whole working folder again, as Maintainer's always did.
  it("a project coordinator's app_read reads its whole working folder, not only .bot", () => {
    const cwd = join(tempDir("codex-app-read-folder"), "bot");
    mkdirSync(join(cwd, ".bot", "worktrees", "fix"), { recursive: true });
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, ".bot", "memory.md"), "memory");
    writeFileSync(join(cwd, ".bot", "worktrees", "fix", "a.ts"), "code");
    writeFileSync(join(cwd, "src", "a.ts"), "code");
    const session = new CodexSession(config({ cwd }));
    ready(session);
    session.send("Read");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    const read = (path: string) => new Out(session.receive(toolCall("app_read", { path }))).writes[0].result.success;
    for (const path of ["src/a.ts", ".bot/memory.md", ".bot/worktrees/fix/a.ts", "."]) expect(read(path), path).toBe(true);
  });

  it("a thread started while app_read said it read only .bot still resumes", () => {
    const threads = new CodexThreads(tempDir("codex-own-files-stamp"));
    const ownFiles = JSON.stringify(JSON.parse(MANAGED_TOOL_SIGNATURE).map((tool: any) => tool.name !== "app_read" ? tool : { ...tool,
      description: "Read a UTF-8 text file or list one level of a directory among this bot's own files: its .bot folder (memory, archive, attachments, artifacts, workers' logs; not .bot/worktrees), or the main bot's and Maintainer's own folder. Files up to 1 MiB return at most 4096 Unicode characters per call. Directory entries are capped at 100 and may be truncated. Paths must stay there after resolving symlinks. Secret-like names are blocked.",
      inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, path: { ...tool.inputSchema.properties.path,
        description: "A path relative to this bot's folder (such as .bot/memory.md), or an absolute path inside its own files. Use .bot (the main bot: .) to list them." } } } }));
    expect(ownFiles).not.toBe(MANAGED_TOOL_SIGNATURE);
    mkdirSync(threads.folder, { recursive: true });
    writeFileSync(join(threads.folder, "s.managed"), JSON.stringify({ thread: "t", tools: ownFiles }));
    expect(threads.isManaged("s", "t")).toBe(true);
    writeFileSync(join(threads.folder, "s.managed"), JSON.stringify({ thread: "t", tools: ownFiles.replace("Use .bot", "Use .bots") }));
    expect(threads.isManaged("s", "t")).toBe(false);
  });

  it("a thread stamped before app_send_message named app_progress still resumes", () => {
    const threads = new CodexThreads(tempDir("codex-send-progress-stamp"));
    const before = JSON.stringify(JSON.parse(MANAGED_TOOL_SIGNATURE).map((tool: any) => tool.name !== "app_send_message" ? tool
      : { ...tool, description: tool.description.slice(0, tool.description.indexOf(" To let the user see")) }));
    expect(before).not.toContain("app_progress");
    mkdirSync(threads.folder, { recursive: true });
    writeFileSync(join(threads.folder, "s.managed"), JSON.stringify({ thread: "t", tools: before }));
    expect(threads.isManaged("s", "t")).toBe(true);
  });

  it("reads and pages Unicode text, accepts in-folder absolute paths, and lists a directory", () => {
    const { cwd, read } = fixture();
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "text.txt"), "a🙂中\nb");
    expect(read({ path: "src/text.txt", offset: 1, limit: 2 })).toEqual({
      success: true, payload: { text: "🙂中", next_offset: 3 },
    });
    expect(read({ path: join(cwd, "src", "text.txt"), offset: 3 })).toEqual({
      success: true, payload: { text: "\nb", next_offset: null },
    });
    expect(read({ path: "src" })).toEqual({
      success: true, payload: { entries: [{ name: "text.txt", type: "file" }], truncated: false },
    });
  });

  it("refuses traversal, an outside absolute path, and symlinks to outside files and folders", () => {
    const { cwd, outside, read } = fixture();
    const file = join(outside, "secret.txt");
    writeFileSync(file, "outside contents");
    writeFileSync(join(cwd, "local.txt"), "local");
    symlinkSync(join(cwd, "local.txt"), join(outside, "local-link"));
    mkdirSync(join(cwd, "sub"));
    symlinkSync(file, join(cwd, "file-link"));
    symlinkSync(outside, join(cwd, "dir-link"), "dir");
    for (const path of [file, outside, join(outside, "local-link"), "../bot-sibling/secret.txt", "sub/../local.txt", "file-link", "dir-link", "dir-link/secret.txt"]) {
      expect(read({ path })).toMatchObject({ success: false, payload: { error: expect.any(String) } });
    }
  });

  it.each([
    ".ENV.production", "credentials.json", ".Credentials.json", "private.KEY", "cert.pem", "settings.local.json",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ed25519_sk",
    "signing.P8", "cert.pfx", "vault.jks", "release.keystore", "prod.env", ".pgpass", ".claude.json",
    "cert.p12", ".npmrc", ".netrc", ".git-credentials", "plugin-secrets.json", "auth.json",
  ])("refuses %s and omits it from listings", (name) => {
    const { cwd, read } = fixture();
    writeFileSync(join(cwd, name), "protected bytes");
    expect(read({ path: name })).toMatchObject({ success: false, payload: { error: expect.any(String) } });
    expect(read({ path: "." })).toEqual({ success: true, payload: { entries: [], truncated: false } });
  });

  it.each([
    [".GiT", "config"], [".botling-signing", "opaque"], [".ssh", "config"], [".aws", "config"], [".gnupg", "opaque"],
  ])("refuses directory %s and its contents, and omits it from listings", (directory, name) => {
    const { cwd, read } = fixture();
    mkdirSync(join(cwd, directory));
    const path = join(directory, name);
    writeFileSync(join(cwd, path), "protected bytes");
    expect(read({ path: directory })).toMatchObject({ success: false, payload: { error: expect.any(String) } });
    expect(read({ path })).toMatchObject({ success: false, payload: { error: expect.any(String) } });
    expect(read({ path: "." })).toEqual({ success: true, payload: { entries: [], truncated: false } });
  });

  it("refuses symbolic aliases and hard links to protected files", () => {
    const { cwd, read } = fixture();
    writeFileSync(join(cwd, ".ENV.production"), "protected bytes");
    writeFileSync(join(cwd, "credentials.json"), "protected bytes");
    symlinkSync(".ENV.production", join(cwd, "alias"));
    linkSync(join(cwd, "credentials.json"), join(cwd, "hardlink"));
    for (const path of ["alias", "hardlink"]) expect(read({ path }).success).toBe(false);
    expect(read({ path: "." })).toEqual({
      success: true, payload: { entries: [{ name: "hardlink", type: "file" }], truncated: false },
    });
  });

  it("bounds files, escaped output, directory listings and runtime arguments", () => {
    const { cwd, read } = fixture();
    const maxPage = "\u0001".repeat(4096);
    writeFileSync(join(cwd, "page.txt"), maxPage + "end");
    writeFileSync(join(cwd, "too-big.txt"), Buffer.alloc(1024 * 1024 + 1, 65));
    expect(read({ path: "page.txt", limit: 4096 })).toEqual({
      success: true, payload: { text: maxPage, next_offset: 4096 },
    });
    expect(read({ path: "page.txt", offset: 4096 })).toEqual({
      success: true, payload: { text: "end", next_offset: null },
    });
    for (const args of [{}, { path: "../" }, { path: "too-big.txt" }, { path: "page.txt", limit: 4097 }, { path: "page.txt", offset: -1 }]) {
      expect(read(args).success).toBe(false);
    }
    for (let n = 0; n < 101; n++) writeFileSync(join(cwd, `item-${n}`), "");
    const listing = read({ path: "." });
    expect(listing).toMatchObject({ success: true, payload: { truncated: true } });
    expect(listing.payload.entries).toHaveLength(100);
  });

  it("truncates a directory listing at the serialized byte budget before the entry cap", () => {
    const { cwd, read } = fixture();
    for (let n = 0; n < 100; n++) {
      const name = `${100 + n}-${"界".repeat(82)}`;
      writeFileSync(join(cwd, name), "");
    }
    const listing = read({ path: "." });
    expect(listing).toMatchObject({ success: true, payload: { truncated: true } });
    expect(listing.payload.entries.length).toBeGreaterThan(0);
    expect(listing.payload.entries.length).toBeLessThan(100);
    expect(Buffer.byteLength(JSON.stringify(JSON.stringify(listing.payload, null, 2)))).toBeLessThanOrEqual(28 * 1024);
  });

  it("refuses a new workspace inode at the same path", () => {
    const { cwd, read } = fixture();
    writeFileSync(join(cwd, "readme"), "original");
    expect(read({ path: "readme" }).success).toBe(true);
    renameSync(cwd, cwd + "-moved");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "readme"), "replacement");
    expect(read({ path: "readme" }).success).toBe(false);
  });

  it("refuses binary even when the requested page contains only text", () => {
    const { cwd, read } = fixture();
    writeFileSync(join(cwd, "nul"), Buffer.from([65, 66, 0]));
    writeFileSync(join(cwd, "bad-utf8"), Buffer.from([65, 66, 0xff]));
    for (const path of ["nul", "bad-utf8"]) expect(read({ path, limit: 1 }).success).toBe(false);
  });

  it("refuses a replacement workspace, another thread and a stale turn", () => {
    const { cwd, outside, read } = fixture();
    writeFileSync(join(cwd, "readme"), "inside");
    expect(read({ path: "readme" }, { threadId: "other-thread" }).success).toBe(false);
    expect(read({ path: "readme" }, { turnId: "other-turn" }).success).toBe(false);
    writeFileSync(join(outside, "readme"), "outside");
    expect(read({ path: "readme" }).success).toBe(true);
    renameSync(cwd, cwd + "-moved");
    symlinkSync(outside, cwd, "dir");
    expect(read({ path: "readme" }).success).toBe(false);
  });
});

describe("Codex head: app-managed workers", () => {
  it("app_handoff starts a worker thread; its report wakes the coordinator, which checkpoints and says what came of it", () => {
    const session = new CodexSession(config({ workerModel: "gpt-worker" }));
    ready(session);
    session.send("Build it");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    const handed = new Out(session.receive(toolCall("app_handoff", { instructions: "Build the parser\nwith tests", name: "Parser" })));
    // The receipt goes first.
    expect(handed.writes[0].id).toBe(serverId);
    const { task_id: task, status } = receipt(handed);
    expect(status).toBe("accepted");
    expect(handed.of("toolUse")).toMatchObject([{ id: task, tool: "Agent", title: "Delegate Parser", parent: null, input: { description: "Parser", subagent_type: "codex-worker", run_in_background: true } }]);
    expect(handed.of("subagentStarted")).toMatchObject([{ id: task, description: "Parser", type: "codex-worker", background: true }]);
    expect(handed.of("managedPending")).toEqual([{ kind: "managedPending", pending: true }]);
    const workerStart = handed.params("thread/start");
    expect(workerStart).toMatchObject({ cwd: "/tmp/bot", approvalPolicy: "on-request", sandbox: "workspace-write", developerInstructions: expect.stringContaining("You are a worker."), model: "gpt-worker", config: { "features.multi_agent": false, "agents.enabled": false } });
    // A worker thread's dynamic tools: a note to its owner, the browser, the Note's read tools and html_preview.
    expect(workerStart.dynamicTools.map((t: { name: string }) => t.name)).toEqual(["app_notify_owner", "app_wait", "app_progress", "app_browser_tabs", "app_browser_open", "app_browser_requests", "app_browser_extract", "app_note_outline", "app_note_read", "app_note_search", "html_preview"]);
    expect(session.workerRecords).toMatchObject([{ id: task, name: "Parser", run: 1, wasActive: true, reportPending: false }]);
    // The same request again (a retry) gets the same receipt and starts nothing.
    expect(new Out(session.receive(JSON.stringify({ method: "item/tool/call", id: serverId, params: { threadId: COORD, turnId: "t1", callId: `call-${serverId}`, tool: "app_handoff", arguments: { instructions: "Build the parser\nwith tests", name: "Parser" } } }))).writes[0]).toEqual(handed.writes[0]);
    // The coordinator's turn ends; the worker's thread and turn start.
    expect(replay(session, [agent(COORD, "t1", "A worker has it."), note("turn/completed", { threadId: COORD, turn: { id: "t1", status: "completed" } })]).results).toEqual([{ ok: true, text: "A worker has it." }]);
    const workerTurn = new Out(session.receive(JSON.stringify({ id: 4, result: { thread: { id: "w1" } } })));
    expect(workerTurn.params("turn/start")).toMatchObject({ threadId: "w1", input: [{ type: "text", text: "Build the parser\nwith tests" }] });
    session.receive(JSON.stringify({ id: 5, result: { turn: { id: "wt1" } } }));
    const work = replay(session, [
      note("item/started", { threadId: "w1", turnId: "wt1", item: { type: "commandExecution", id: "c1", command: "npm test", commandActions: [] } }),
      note("item/completed", { threadId: "w1", turnId: "wt1", item: { type: "commandExecution", id: "c1", command: "npm test", status: "completed", exitCode: 0, aggregatedOutput: "ok" } }),
      agent("w1", "wt1", "Parser built; 12 tests pass."),
    ]);
    expect(work.of("toolUse")).toMatchObject([{ parent: task, tool: "Bash" }]);
    expect(work.of("toolResult")).toMatchObject([{ parent: task, output: "ok" }]);
    expect(work.of("subagentText")).toEqual([{ kind: "subagentText", parent: task, text: "Parser built; 12 tests pass." }]);
    const ended = new Out(session.receive(note("turn/completed", { threadId: "w1", turn: { id: "wt1", status: "completed" } })));
    expect(ended.of("subagentEnded")).toEqual([{ kind: "subagentEnded", id: task, status: "completed", summary: "Parser built; 12 tests pass." }]);
    expect(ended.of("backgroundTurn")).toEqual([{ kind: "backgroundTurn", taskId: task, run: 1 }]);
    // As in 1.x, nothing is pending once its report turn has started (that turn keeps the bot awake).
    expect(ended.of("managedPending")).toEqual([{ kind: "managedPending", pending: false }]);
    const report = ended.params("turn/start");
    expect(report.threadId).toBe(COORD);
    expect(report.input).toEqual([]);
    expect(report.toolOutput.name).toBe("app_task_result");
    expect(JSON.parse(report.toolOutput.output)).toMatchObject({ task_id: task, name: "Parser", thread_id: "w1", turn_id: "wt1", run: 1, status: "completed", report: "Parser built; 12 tests pass.", objective_status: "unverified" });
    expect(session.workerRecords).toMatchObject([{ id: task, wasActive: false, reportPending: true, status: "completed" }]);
    session.receive(JSON.stringify({ id: 6, result: { turn: { id: "t2" } } }));
    const checkpoint = new Out(session.receive(toolCall("app_task_checkpoint", { task_id: task, outcome: "complete", evidence: "12 tests pass" }, "t2")));
    expect(receipt(checkpoint)).toEqual({ task_id: task, outcome: "complete", recorded: true });
    expect(checkpoint.of("toolUse")).toMatchObject([{ tool: "app_task_checkpoint", title: "Task checkpoint: complete" }]);
    const done = replay(session, [agent(COORD, "t2", "The parser is built and tested."), note("turn/completed", { threadId: COORD, turn: { id: "t2", status: "completed" } })]);
    expect(done.results).toEqual([{ ok: true, text: "The parser is built and tested." }]);
    expect(session.workerRecords).toMatchObject([{ id: task, wasActive: false, reportPending: false }]);
  });

  it("a report with no checkpoint gets one hidden reconciliation turn, then the evidence as an error", () => {
    const session = new CodexSession(config({ restoredWorkers: [{ id: "task-1", name: "Parser", instructions: "Build", thread: "w1", run: 1, wasActive: false, reportPending: true, report: "built", status: "completed" }] }));
    const start = new Out(ready(session));
    expect(start.of("backgroundTurn")).toEqual([{ kind: "backgroundTurn", taskId: "task-1", run: 1 }]);
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    const first = replay(session, [agent(COORD, "t1", "It is built."), note("turn/completed", { threadId: COORD, turn: { id: "t1", status: "completed" } })]);
    expect(first.results).toEqual([{ ok: true, text: "" }]);
    expect(first.of("backgroundTurn")).toHaveLength(1);
    expect(JSON.parse(first.params("turn/start").toolOutput.output).reconciliation_attempt).toBe(1);
    session.receive(JSON.stringify({ id: 4, result: { turn: { id: "t2" } } }));
    const second = replay(session, [agent(COORD, "t2", "Still built."), note("turn/completed", { threadId: COORD, turn: { id: "t2", status: "completed" } })]);
    expect(second.results).toEqual([{ ok: false, text: handbackFallback({ name: "Parser", task: "task-1", status: "completed", report: "built" }, "No acceptance checkpoint or next owner action was recorded after one reconciliation. The user objective remains unverified; no automatic retry is scheduled.") }]);
  });

  it("a worker at work when the app stopped is interrupted (no report turn, as a Claude worker); app_send_message resumes its session", () => {
    const session = new CodexSession(config({ restoredWorkers: [{ id: "task-1", name: "Parser", instructions: "Build", thread: "w1", run: 1, wasActive: true, reportPending: false }] }));
    expect(new Out(ready(session)).of("backgroundTurn")).toEqual([]);
    expect(session.workerInfos).toMatchObject([{ id: "task-1", run: 1, state: "interrupted" }]);
    const again = new Out(session.receive(toolCall("app_send_message", { task_id: "task-1", message: "Carry on" })));
    expect(receipt(again)).toEqual({ task_id: "task-1", status: "accepted" });
    expect(again.params("thread/resume")).toMatchObject({ threadId: "w1", excludeTurns: true });
    expect(again.of("subagentStarted")).toMatchObject([{ id: "task-1", prompt: "Carry on", execution: { run: 2 } }]);
    // The journal keeps the hand-off's task; the follow-up is the run's scope.
    expect(session.workerRecords).toMatchObject([{ id: "task-1", run: 2, wasActive: true, instructions: "Build", ownershipInstructions: "Carry on" }]);
    // A resumed worker's instructions are appended before its turn, which has the follow-up's words only (no replay).
    const injected = new Out(session.receive(JSON.stringify({ id: again.writes.find((w) => w.method === "thread/resume").id, result: { thread: { id: "w1" } } })));
    expect(injected.methods).toEqual(["thread/inject_items"]);
    const turn = new Out(session.receive(JSON.stringify({ id: injected.writes[0].id, result: {} }))).params("turn/start");
    expect(turn).toMatchObject({ threadId: "w1", input: [{ type: "text", text: "Carry on" }] });
  });

  it("stop interrupts workers (no report, resumable); routines need their file, a monitor its owning turn; others' calls are refused", () => {
    const session = new CodexSession(config());
    ready(session);
    session.send("go");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    expect(receipt(new Out(session.receive(toolCall("app_routines", { operation: "list" }))))).toEqual({ error: expect.stringContaining("Routine storage is unavailable for this session") });
    const monitor = new Out(session.receive(toolCall("app_monitor_start", { command: "ls" })));
    expect(receipt(monitor)).toMatchObject({ command: "ls", status: "awaitingApproval", wake: "none", cwd: "/tmp/bot" });
    expect(monitor.of("permission")).toMatchObject([{ tool: "Monitored command", requestId: `monitor:${receipt(monitor).monitor_id}` }]);
    expect(receipt(new Out(session.receive(toolCall("app_monitor_start", { command: "ls" }, "not-this-turn"))))).toEqual({ error: "A monitor must be created by the current owning Codex turn." });
    expect(receipt(new Out(session.receive(toolCall("app_handoff", { instructions: "x", role: "component-editor" }))))).toEqual({ error: expect.stringContaining("component-editor") });
    const handed = new Out(session.receive(toolCall("app_handoff", { instructions: "Slow job" })));
    const task = receipt(handed).task_id;
    session.receive(JSON.stringify({ id: 4, result: { thread: { id: "w1" } } }));
    session.receive(JSON.stringify({ id: 5, result: { turn: { id: "wt1" } } }));
    expect(session.runningWorkers).toEqual([task]);
    const foreign = JSON.stringify({ method: "item/tool/call", id: 999, params: { threadId: "w1", tool: "app_handoff", arguments: { instructions: "nested" } } });
    expect(receipt(new Out(session.receive(foreign)))).toEqual({ error: "App handoff tools are available only to the active coordinator." });
    const stopped = new Out(session.stop());
    expect(stopped.params("turn/interrupt")).toEqual({ threadId: "w1", turnId: "wt1" });
    expect(stopped.of("subagentEnded")).toEqual([{ kind: "subagentEnded", id: task, status: "interrupted", summary: INTERRUPTED_REPORT.quit }]);
    expect(session.workerInfos).toMatchObject([{ id: task, state: "interrupted" }]);
    // Its monitors too: the card goes, nothing will run or wake.
    expect(stopped.of("permissionCancelled")).toEqual([{ kind: "permissionCancelled", requestId: `monitor:${receipt(monitor).monitor_id}` }]);
    expect(replay(session, [note("turn/completed", { threadId: "w1", turn: { id: "wt1", status: "interrupted" } })]).all).toEqual([]);
  });

  it("a failed worker turn reports its error; a worker that said nothing reports failed", () => {
    const session = new CodexSession(config());
    ready(session);
    session.send("go");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    const task = receipt(new Out(session.receive(toolCall("app_handoff", { instructions: "Job" })))).task_id;
    session.receive(JSON.stringify({ id: 4, result: { thread: { id: "w1" } } }));
    session.receive(JSON.stringify({ id: 5, result: { turn: { id: "wt1" } } }));
    const out = new Out(session.receive(note("turn/completed", { threadId: "w1", turn: { id: "wt1", status: "completed" } })));
    expect(out.of("subagentEnded")).toEqual([{ kind: "subagentEnded", id: task, status: "failed", summary: NO_REPORT }]);
    // A failed worker shows failed, not idle (its report waits for the coordinator meanwhile).
    expect(session.workerInfos).toMatchObject([{ id: task, state: "reportPending" }]);
    // The coordinator's turn still runs: the report waits for it.
    expect(out.of("backgroundTurn")).toEqual([]);
    expect(replay(session, [agent(COORD, "t1", "ok"), note("turn/completed", { threadId: COORD, turn: { id: "t1", status: "completed" } })]).of("backgroundTurn")).toHaveLength(1);
  });
});

describe("codex-threads (1.x's layout)", () => {
  it("keeps each session's thread, the ones before it, the tool stamp and the workers", () => {
    const dir = tempDir("codex-threads");
    const threads = new CodexThreads(join(dir, "codex-threads"));
    const session = "6A0B0000-0000-4000-8000-0000000000AA";
    expect(threads.thread(session)).toBeNull();
    threads.save("thread-1", session);
    threads.save("thread-2", session);
    threads.save("thread-2", session);
    expect(threads.thread(session)).toBe("thread-2");
    expect(readFileSync(join(dir, "codex-threads", session.toLowerCase()), "utf8")).toBe("thread-2");
    expect(readFileSync(join(dir, "codex-threads", `${session.toLowerCase()}.previous-threads`), "utf8")).toBe("thread-1\n");
    expect(threads.isManaged(session, "thread-2")).toBe(false);
    threads.markManaged("thread-2", session);
    expect(threads.isManaged(session, "thread-2")).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "codex-threads", `${session.toLowerCase()}.managed`), "utf8")).tools).toBe(MANAGED_TOOL_SIGNATURE);
    const priorTools = JSON.stringify(JSON.parse(MANAGED_TOOL_SIGNATURE).filter((tool: { name: string }) => tool.name !== "app_read"));
    writeFileSync(join(dir, "codex-threads", `${session.toLowerCase()}.managed`), JSON.stringify({ thread: "thread-2", tools: priorTools }));
    expect(threads.isManaged(session, "thread-2")).toBe(true);
    expect(threads.isManaged(session, "thread-1")).toBe(false);
    // A stamp from other tools (an older build) is not this coordinator.
    writeFileSync(join(dir, "codex-threads", `${session.toLowerCase()}.managed`), JSON.stringify({ thread: "thread-2", tools: "[]" }));
    expect(threads.isManaged(session, "thread-2")).toBe(false);
    threads.saveWorkers([{ id: "t", name: "n", instructions: "i", run: 1, wasActive: false, reportPending: false }], session);
    expect(threads.workers(session)).toEqual([{ id: "t", name: "n", instructions: "i", run: 1, wasActive: false, reportPending: false }]);
    mkdirSync(join(dir, "x"), { recursive: true });
    writeFileSync(join(dir, "codex-threads", "bad.workers.json"), "{");
    expect(threads.workers("bad")).toEqual([]);
  });
});

describe("Codex head: command monitors after a restart (CommandMonitor.reconcile)", () => {
  const monitor = (change: Record<string, unknown>) => ({ id: "m1", owner: "6A0B0000-0000-4000-8000-0000000000AA", command: "make test", cwd: "/tmp/bot", state: "running", stdout: "", stderr: "", detail: "", wake: "none", createdAt: 1, ...change }) as any;
  const ready = (session: CodexSession) => {
    session.start();
    return replay(session, [JSON.stringify({ id: 1, result: {} }), JSON.stringify({ id: 2, result: { thread: { id: "th-1" } } })]);
  };

  it("a command that was running is reported interrupted, never run again", () => {
    const session = new CodexSession(config({ ownerSession: "6a0b0000-0000-4000-8000-0000000000aa", restoredMonitors: [monitor({})] }));
    expect(session.monitorRecords[0]).toMatchObject({ state: "interrupted", wake: "pending" });
    expect(session.monitorRecords[0].detail).toMatch(/the command was not rerun/);
    const out = ready(session);
    expect(out.methods).not.toContain("command/exec");
    const start = out.params("turn/start");
    expect(start.toolOutput.name).toBe("app_monitor_result");
    expect(JSON.parse(start.toolOutput.output)).toMatchObject({ monitor_id: "m1", status: "interrupted", exit_code: null, wake: "dispatching" });
    expect(out.of("backgroundTurn")).toHaveLength(1);
  });

  it("one awaiting approval is not started; one cancelling is cancelled with its wake suppressed; a wake mid-dispatch becomes uncertain", () => {
    const session = new CodexSession(config({
      ownerSession: "6A0B0000-0000-4000-8000-0000000000AA",
      restoredMonitors: [monitor({ id: "a", state: "awaitingApproval" }), monitor({ id: "b", state: "cancelling" }), monitor({ id: "c", state: "succeeded", exitCode: 0, wake: "dispatching" }), monitor({ id: "d", owner: "someone-else" })],
    }));
    const records = session.monitorRecords;
    expect(records.map((r) => [r.id, r.state, r.wake])).toEqual([["a", "interrupted", "pending"], ["b", "cancelled", "suppressed"], ["c", "succeeded", "uncertain"]]);
    expect(records[0]!.detail).toBe("Restarted while awaiting approval. The command was not started; no rerun was performed.");
    expect(records[2]!.detail).toMatch(/No duplicate wake was sent\.$/);
  });

  it("app_monitor_cancel clears a callback left uncertain, without running the command or its callback again", () => {
    const owner = "6A0B0000-0000-4000-8000-0000000000AA";
    const session = new CodexSession(config({ ownerSession: owner, restoredMonitors: [monitor({ state: "succeeded", exitCode: 0, wake: "dispatching" })] }));
    ready(session);
    expect(session.restartBlocker).toBeDefined();
    const out = replay(session, [JSON.stringify({ id: 99, method: "item/tool/call", params: { threadId: "th-1", tool: "app_monitor_cancel", arguments: { monitor_id: "m1" } } })]);
    expect(out.methods).toEqual(["(answer)"]);
    expect(session.monitorRecords[0]).toMatchObject({ state: "succeeded", wake: "suppressed" });
    expect(session.restartBlocker).toBeUndefined();
    const later = new CodexSession(config({ ownerSession: owner, restoredMonitors: session.monitorRecords }));
    expect(later.restartBlocker).toBeUndefined();
    expect(ready(later).methods).not.toContain("turn/start");
  });

  it("stopping the session leaves an uncertain callback uncertain", () => {
    const session = new CodexSession(config({ ownerSession: "6A0B0000-0000-4000-8000-0000000000AA", restoredMonitors: [monitor({ state: "succeeded", exitCode: 0, wake: "dispatching" })] }));
    ready(session);
    session.stop();
    expect(session.monitorRecords[0]).toMatchObject({ wake: "uncertain" });
  });

  it("app_monitor_start outside the owning turn is refused; status and cancel answer for its monitors", () => {
    const session = new CodexSession(config({ ownerSession: "6A0B0000-0000-4000-8000-0000000000AA" }));
    ready(session);
    const call = (tool: string, args: unknown, extra: Record<string, unknown> = {}) =>
      replay(session, [JSON.stringify({ id: 99, method: "item/tool/call", params: { threadId: "th-1", tool, arguments: args, ...extra } })]);
    const refused = call("app_monitor_start", { command: "ls" });
    expect(JSON.parse(refused.writes[0].result.contentItems[0].text)).toEqual({ error: "A monitor must be created by the current owning Codex turn." });
    const status = replay(session, [JSON.stringify({ id: 100, method: "item/tool/call", params: { threadId: "th-1", tool: "app_monitor_status", arguments: {} } })]);
    expect(JSON.parse(status.writes[0].result.contentItems[0].text)).toEqual({ monitors: [] });
  });
});

it("reports worker session metadata and attributable absolute output without using coordinator usage", () => {
  const session = new CodexSession(config({ model: "coordinator", effort: "low", workerEffort: "high" }));
  ready(session);
  session.send("Review");
  session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
  const handed = new Out(session.receive(toolCall("app_handoff", { instructions: "Review the patch", name: "Review" })));
  const task = receipt(handed).task_id;
  const request = handed.writes.find((write) => write.method === "thread/start");
  const started = new Out(session.receive(JSON.stringify({ id: request.id, result: { thread: { id: "worker-thread" }, model: "actual-worker", reasoningEffort: "medium", serviceTier: "priority" } })));
  expect(started.of("subagentRuntime")).toMatchObject([{ id: task, model: "actual-worker", runtime: { engine: "codex", reasoningEffort: "medium", serviceTier: "priority" } }]);
  const turn = started.writes.find((write) => write.method === "turn/start");
  const accepted = new Out(session.receive(JSON.stringify({ id: turn.id, result: { turn: { id: "worker-turn" } } })));
  expect(accepted.of("subagentRuntime")).toMatchObject([{ id: task, runtime: { reasoningEffort: "high", serviceTier: "priority" } }]);
  const usage = new Out(session.receive(note("thread/tokenUsage/updated", { threadId: "worker-thread", tokenUsage: { total: { inputTokens: 900, outputTokens: 100 } } })));
  // The run's own output (one counter per run of the thread).
  expect(usage.of("subagentOutput")).toEqual([{ kind: "subagentOutput", id: task, counter: "thread:worker-thread:run1", tokens: 100 }]);
  expect(new Out(session.receive(note("thread/tokenUsage/updated", { threadId: COORD, tokenUsage: { total: { outputTokens: 9000 } } }))).of("subagentOutput")).toEqual([]);
  expect(new Out(session.receive(note("thread/tokenUsage/updated", { threadId: "worker-thread", tokenUsage: { total: { outputTokens: true } } }))).of("subagentOutput")).toEqual([]);
});

it("a tokenUsage/updated with no total object leaves the coordinator's tokens as they were (CS-03 m04)", () => {
  const session = new CodexSession(config({}));
  ready(session);
  session.receive(note("thread/tokenUsage/updated", { threadId: COORD, tokenUsage: { total: { inputTokens: 500, outputTokens: 40, cachedInputTokens: 100 } } }));
  const before = { ...session.tokensTotal };
  expect(before).not.toEqual({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
  for (const tokenUsage of [{ last: { totalTokens: 9 } }, { total: null, last: { totalTokens: 9 } }, { total: 7 }]) {
    session.receive(note("thread/tokenUsage/updated", { threadId: COORD, tokenUsage }));
    expect(session.tokensTotal, JSON.stringify(tokenUsage)).toEqual(before);
  }
});

it("takes an effort on app_handoff: the handoff's, else the Codex workers' setting, else the coordinator's; one Codex does not take is ignored with a notice", () => {
  const session = new CodexSession(config({ model: "coordinator", effort: "low", workerEffort: "high" }));
  ready(session);
  session.send("Review");
  session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
  const turnEffort = (args: Record<string, unknown>) => {
    const handed = new Out(session.receive(toolCall("app_handoff", { instructions: "Work", ...args })));
    const answer = receipt(handed);
    const request = handed.writes.find((write) => write.method === "thread/start");
    const started = new Out(session.receive(JSON.stringify({ id: request.id, result: { thread: { id: `thread-${answer.task_id}` } } })));
    return { answer, effort: started.writes.find((write) => write.method === "turn/start").params.effort };
  };
  const chosen = turnEffort({ effort: "xhigh" });
  expect(chosen.effort).toBe("xhigh");
  expect(chosen.answer).toMatchObject({ status: "accepted", effort: "xhigh" });
  expect(chosen.answer.notice).toBeUndefined();
  expect(turnEffort({}).effort).toBe("high");
  const odd = turnEffort({ effort: "max" });
  expect(odd.effort).toBe("high");
  expect(odd.answer).toMatchObject({ status: "accepted", effort: "high" });
  expect(odd.answer.notice).toContain('"max"');
  expect(odd.answer.notice).toContain("low, medium, high, xhigh");
  const coordinatorOnly = new CodexSession(config({ model: "coordinator", effort: "medium" }));
  ready(coordinatorOnly);
  coordinatorOnly.send("Review");
  coordinatorOnly.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
  const handed = new Out(coordinatorOnly.receive(toolCall("app_handoff", { instructions: "Work" })));
  const request = handed.writes.find((write) => write.method === "thread/start");
  const started = new Out(coordinatorOnly.receive(JSON.stringify({ id: request.id, result: { thread: { id: "w" } } })));
  expect(started.writes.find((write) => write.method === "turn/start").params.effort).toBe("medium");
});

it("dispatches discovery and updates advertised models only for the active coordinator turn", async () => {
  const dir = tempDir("codex-discovery-turn");
  const profile = mainProfile(dir);
  mkdirSync(profile.storeDir, { recursive: true });
  let queries = 0;
  const bot = new Bot({
    profile, deferStartup: true, ledger: new ProcessLedger(join(dir, "ledger.json")),
    headConfig() { throw Error("Unexpected engine launch"); }, prompts() { throw Error("Unexpected prompt"); },
    emit() {}, log() {}, approvalTimeoutMs: 100, idleMs: 60000, interruptGraceMs: 10,
    engineModels: async () => {
      const id = `preview-${++queries}`;
      return { status: "ready", source: "fixture", message: "", models: [{ id, name: id, efforts: null, isDefault: false }] };
    },
  });
  const session = new CodexSession(config({ workerCore: options => bot.workers.workerCore(options, {}) }));
  const query = async (turnId?: string | null) => {
    const request = JSON.parse(toolCall("app_list_models", { engine: "codex" }));
    request.params.turnId = turnId;
    const outputs = session.receive(JSON.stringify(request));
    for (const output of outputs) {
      if (output.kind === "browser") await bot.botTool(output.tool, output.args, output.worker ? "worker" : "coordinator");
    }
    return outputs;
  };
  const refused = [expect.objectContaining({ kind: "write", value: expect.objectContaining({ result: expect.objectContaining({ success: false }) }) })];
  try {
    ready(session);
    session.send("First catalog");
    // The turn exists but Codex hasn't confirmed its id. Two null ids cannot authorize a call.
    expect(await query(null)).toEqual(refused);
    session.receive(note("turn/started", { threadId: COORD, turn: { id: "t1" } }));
    await query("t1");
    expect(queries).toBe(1);
    session.receive(note("turn/completed", { threadId: COORD, turn: { id: "t1", status: "completed" } }));
    expect(await query("t1")).toEqual(refused);
    session.send("Next catalog");
    session.receive(note("turn/started", { threadId: COORD, turn: { id: "t2" } }));
    expect(await query("t1")).toEqual(refused);
    expect(await query()).toEqual(refused);
    expect(queries).toBe(1);
    expect(session.core.isAdvertisedModel("codex", "preview-1")).toBe(true);
    expect(session.core.isAdvertisedModel("codex", "preview-2")).toBe(false);

    await query("t2");
    session.interrupt();
    expect(await query("t2")).toEqual(refused);
    expect(queries).toBe(2);
    expect(session.core.isAdvertisedModel("codex", "preview-2")).toBe(true);
    expect(session.core.isAdvertisedModel("codex", "preview-1")).toBe(false);
  } finally {
    await session.core.close();
    await bot.shutdown({ tidy: false });
  }
});

it("takes a Codex model on app_handoff (a listed slug, or a short name like luna); the worker's thread starts on it", () => {
  const models = () => [
    { slug: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", listed: true },
    { slug: "gpt-reserve", displayName: "GPT-Reserve", listed: false },
    { slug: "gpt-6-luna", displayName: "GPT-6-Luna", listed: true },
    { slug: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", listed: true },
  ];
  const session = new CodexSession(config({ model: "coordinator", workerModel: "gpt-6.1-sol", workerModels: models,
    workerCore: options => new WorkerCore({...options, advertisedModel:(engine,id)=> engine==="codex" && id==="runtime/CaseSensitive"}) }));
  ready(session);
  session.send("Review");
  session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
  const hand = (args: Record<string, unknown>) => {
    const handed = new Out(session.receive(toolCall("app_handoff", { instructions: "Work", ...args })));
    return { answer: receipt(handed), start: handed.writes.find((write) => write.method === "thread/start") };
  };
  expect(session.receive(toolCall("app_list_models",{engine:"codex"}))).toEqual([
    expect.objectContaining({kind:"browser",tool:"app_list_models",args:{engine:"codex"}}),
  ]);
  const foreign=JSON.parse(toolCall("app_list_models",{engine:"codex"}));
  foreign.params.threadId="worker";
  expect(new Out(session.receive(JSON.stringify(foreign))).writes[0].result.success).toBe(false);
  expect(hand({model:"runtime/CaseSensitive"}).start.params.model).toBe("runtime/CaseSensitive");
  const exact = hand({ model: "gpt-6-luna" });
  expect(exact.start.params.model).toBe("gpt-6-luna");
  expect(exact.answer).toMatchObject({ status: "accepted", model: "gpt-6-luna" });
  // The short name: the newest listed model it names.
  const alias = hand({ model: "Luna" });
  expect(alias.start.params.model).toBe("gpt-6-luna");
  expect(alias.answer).toMatchObject({ status: "accepted", model: "gpt-6-luna" });
  expect(hand({ model: "GPT-5.6-Luna" }).start.params.model).toBe("gpt-5.6-luna");
  // None: the Codex workers' setting.
  const plain = hand({});
  expect(plain.start.params.model).toBe("gpt-6.1-sol");
  expect(plain.answer.notice).toBeUndefined();
  // A model Codex does not offer: refused, no worker starts.
  const unknown = hand({ model: "opus" });
  expect(unknown.start).toBeUndefined();
  expect(unknown.answer.error).toContain("gpt-6-luna");
});

describe("monitor owner authorization", () => {
  it("rejects worker start/status/cancel with intent, without approval, command or coordinator wake", () => {
    const s = new CodexSession(config()); ready(s); s.send("authorized work");
    s.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    for (const tool of ["app_monitor_start", "app_monitor_status", "app_monitor_cancel"]) {
      const call = JSON.parse(toolCall(tool, { command: "echo child", monitor_id: "other" }));
      call.params.threadId = "child-thread";
      const out = new Out(s.receive(JSON.stringify(call)));
      expect(out.writes[0].result.success).toBe(false);
      expect(receipt(out)).toMatchObject({ code: "coordinator_only_monitor", handback: { tool, input: { command: "echo child" }, owner_session_id: null, requester_thread_id: "child-thread" } });
      expect(out.items).toEqual([]);
      expect(out.methods).toEqual(["(answer)"]);
    }
    expect(s.monitorRecords).toEqual([]);
  });

  // 2026-11-30 (eeg / Colab L4): a worker handed a networked start (a metered Colab start) back as a monitor request; the
  // coordinator's monitor runs in the workspace sandbox with network off, so the hand-back could never run and the user
  // saw a reply that named no owner or failed stage. The hand-back the worker reads must say so, keeping every boundary.
  it("tells the worker the coordinator monitor has no network, so a networked command is reported as a blocker", () => {
    const s = new CodexSession(config()); ready(s); s.send("authorized work");
    s.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    const call = JSON.parse(toolCall("app_monitor_start", { command: "python3 colab_meter.py start --max-minutes 20" }));
    call.params.threadId = "child-thread";
    const answer = receipt(new Out(s.receive(JSON.stringify(call))));
    expect(answer).toMatchObject({ code: "coordinator_only_monitor", executed: false });
    expect(answer.error).toContain("network disabled");
    expect(answer.error).toContain("blocker");
    for (const boundary of ["existing user-authorized scope", "Do not substitute a shell background job", "treat this rejection as approval"]) expect(answer.error).toContain(boundary);
    expect(s.monitorRecords).toEqual([]);
  });
});

it.each([false, true])("coordinator monitor still requires Allow once with bypass=%s and cannot expand command sandbox", bypassPermissions => {
  const s = new CodexSession(config({ bypassPermissions, autoMode: true, ownerSession: "OWNER", writableRoots: ["/tmp/authorized"] }));
  ready(s); s.send("already authorized command");
  s.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
  const started = new Out(s.receive(toolCall("app_monitor_start", { command: "echo ok", cwd: "/outside", networkAccess: true })));
  const m = receipt(started);
  expect(started.params("command/exec")).toBeUndefined();
  expect(started.of("permission")).toHaveLength(1);
  expect(m).toMatchObject({ status: "awaitingApproval", owner_role: "coordinator", owner_session_id: "owner", owner_thread_id: COORD, owner_turn_id: "t1", cwd: "/tmp/bot" });
  const allowed = new Out(s.answer(`monitor:${m.monitor_id}`, true));
  expect(allowed.params("command/exec")).toMatchObject({ cwd: "/tmp/bot", sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/tmp/authorized", "/tmp/bot"], networkAccess: false } });
  expect(new Out(s.answer(`monitor:${m.monitor_id}`, true)).writes).toEqual([]);
});

it("authorizes before monitor replay and binds retries to owner, turn and intent", () => {
  const s = new CodexSession(config({ ownerSession: "owner" })); ready(s); s.send("authorized");
  s.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
  const original = JSON.parse(toolCall("app_monitor_start", { command: "echo original" }));
  const accepted = new Out(s.receive(JSON.stringify(original)));
  const child = { ...original, params: { ...original.params, threadId: "child", arguments: { command: "echo other" } } };
  const denied = new Out(s.receive(JSON.stringify(child)));
  expect(denied.writes[0].result.success).toBe(false);
  expect(receipt(denied)).toMatchObject({ code: "coordinator_only_monitor", handback: { input: { command: "echo other" } } });
  expect(receipt(denied)).not.toHaveProperty("monitor_id");
  const retry = new Out(s.receive(JSON.stringify(original)));
  expect(retry.writes).toEqual(accepted.writes);
  expect(retry.items).toEqual([]);
  for (const params of [{ ...original.params, arguments: { command: "echo changed" } }, { ...original.params, callId: "different-call" }, { ...original.params, turnId: "stale" }]) {
    const out = new Out(s.receive(JSON.stringify({ ...original, params })));
    expect(out.writes[0].result.success).toBe(false);
    expect(out.items).toEqual([]);
  }
  expect(s.monitorRecords).toHaveLength(1);
  expect(s.monitorRecords[0].state).toBe("awaitingApproval");
});

it.each([
  { model: "head-model", effort: "low", alternate: false },
  { model: null, effort: null, alternate: false },
  { model: "head-model", effort: "low", alternate: true },
])("an awake Codex head adopts worker settings on its next handoff ($model, alternate=$alternate)", ({ model, effort, alternate }) => {
    let adopted = false;
    const session = new CodexSession(config({
      model, effort, workerModel: "old-model", workerEffort: "high",
      workerCore: options => new WorkerCore({ ...options, workerRoute: () => adopted
        ? { engine: alternate ? "claude" : "codex", model: null, effort: null } : undefined,
        alternateWorkerDefaults: () => alternate ? { model: "saved-codex", effort: "medium" } : { model: null, effort: null } }),
    }));
    ready(session);
    session.send("dispatch");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    adopted = true;
    const handed = new Out(session.receive(toolCall("app_handoff", { instructions: "report", ...(alternate ? { engine: "codex" } : {}) })));
    const start = handed.writes.find(w => w.method === "thread/start");
    const started = new Out(session.receive(JSON.stringify({ id: start.id, result: { thread: { id: "worker" } } })));
    const expected = alternate ? { model: "saved-codex", effort: "medium" } : { model, effort };
    expect(start.params.model ?? null).toBe(expected.model);
    expect(started.params("turn/start").effort ?? null).toBe(expected.effort);
    expect(receipt(handed)).toMatchObject(expected);
  },
);

it.each([
  { requested: "Luna", expectedModel: "gpt-6-luna", expectedEffort: "high" },
  { requested: "gpt-6-luna", expectedModel: "gpt-6-luna", expectedEffort: "high" },
  { requested: "gpt-other", expectedModel: "gpt-other", expectedEffort: "low" },
  { requested: "Other", expectedModel: "gpt-other", expectedEffort: "low" },
  { configuredModel: "Luna", requested: "Luna", expectedModel: "Luna", expectedEffort: "high" },
  { configuredModel: "Luna", requested: " Luna ", expectedModel: "gpt-6-luna", expectedEffort: "low" },
  { configuredModel: "Luna", requested: " Luna ", explicitEffort: "xhigh", expectedModel: "gpt-6-luna", expectedEffort: "xhigh" },
  { configuredModel: "Luna", requested: undefined, expectedModel: "Luna", expectedEffort: "high" },
  { configuredModel: null, requested: "Other", expectedModel: "gpt-other", expectedEffort: "high" },
  { noRoute: true, requested: " Luna ", expectedModel: "gpt-6-luna", expectedEffort: "medium" },
  { requested: "Runtime/ExactCase", expectedModel: "Runtime/ExactCase", expectedEffort: "low" },
  { requested: "Luna", explicitEffort: "medium", expectedModel: "gpt-6-luna", expectedEffort: "medium" },
])("matches the receipt, ledger and wire for $requested at $expectedEffort", ({ configuredModel = "gpt-6-luna", noRoute, requested, explicitEffort, expectedModel, expectedEffort }) => {
  let catalogReads = 0;
  const session = new CodexSession(config({
    model: "gpt-head", effort: "medium",
    workerModels: () => {
      catalogReads++;
      return ["gpt-6-luna", "gpt-other"].map(slug => ({ slug, displayName: slug, listed: true }));
    },
    workerCore: options => new WorkerCore({ ...options,
      advertisedModel: (_, id) => id === "Runtime/ExactCase",
      workerRoute: () => noRoute ? undefined : { engine: "codex", model: configuredModel, effort: "high" },
      alternateWorkerDefaults: () => ({ model: "gpt-other", effort: "low" }),
    }),
  }));
  ready(session);
  session.send("dispatch");
  session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
  const handed = new Out(session.receive(toolCall("app_handoff", { instructions: "report", model: requested, effort: explicitEffort })));
  const start = handed.writes.find(w => w.method === "thread/start");
  const started = new Out(session.receive(JSON.stringify({ id: start.id, result: { thread: { id: "worker" } } })));
  const expected = { model: expectedModel, effort: expectedEffort };
  const accepted = receipt(handed);
  expect(accepted).toMatchObject(expected);
  const data = session.core.get(accepted.task_id)?.engineData;
  expect(data?.model).toBe(expectedModel);
  expect(data?.effort).toBe(noRoute ? undefined : expectedEffort);
  expect(catalogReads).toBeLessThanOrEqual(1);
  expect(start.params.model).toBe(expectedModel);
  expect(started.params("turn/start").effort).toBe(expectedEffort);
  const turn = started.writes.find(w => w.method === "turn/start");
  const active = new Out(session.receive(JSON.stringify({ id: turn.id, result: { turn: { id: "worker-turn" } } })));
  expect(active.of("subagentRuntime")).toMatchObject([{ id: accepted.task_id, runtime: { reasoningEffort: expectedEffort } }]);
});

// Codex calls its dynamic tools without asking: the app asks, unless the thread runs unsandboxed and unasked anyway.
describe("Codex head: app_wait asks", () => {
  const wait = { label: "job", command: "cat state.txt" };
  const call = (threadId: string, turnId: string) => JSON.stringify({ method: "item/tool/call", id: ++serverId, params: { threadId, turnId, callId: `call-${serverId}`, tool: "app_wait", arguments: wait } });

  it.each([{ bypass: false }, { bypass: true }])("a worker thread of the coordinator (%j)", async ({ bypass }) => {
    const session = new CodexSession(config({ bypassPermissions: bypass, asyncOutput: () => {} }));
    ready(session);
    session.send("Build it");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    session.receive(toolCall("app_handoff", { instructions: "Train", name: "Trainer" }));
    replay(session, [note("turn/completed", { threadId: COORD, turn: { id: "t1", status: "completed" } })]);
    session.receive(JSON.stringify({ id: 4, result: { thread: { id: "w1" } } }));
    session.receive(JSON.stringify({ id: 5, result: { turn: { id: "wt1" } } }));
    const registered = vi.spyOn(session.core, "registerWait").mockResolvedValue({ waiting: true, label: "job", until: "", message: "" });
    session.receive(call("w1", "wt1"));
    expect(registered).toHaveBeenCalledWith(expect.any(String), wait, { ask: !bypass });
    await session.core.close();
  });

  it.each([{ bypass: false }, { bypass: true }])("a standalone worker (%j)", async ({ bypass }) => {
    const workerWait = vi.fn(async () => ({}));
    const session = new CodexSession(config({ bypassPermissions: bypass, asyncOutput: () => {}, workerNotify: () => ({}), workerWait }));
    ready(session);
    session.send("Train");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    session.receive(call(COORD, "t1"));
    expect(workerWait).toHaveBeenCalledWith(wait, !bypass);
    await session.core.close();
  });

  it.each([{ bypass: false }, { bypass: true }])("app_progress goes the same way (%j)", async ({ bypass }) => {
    const workerWait = vi.fn(async () => ({}));
    const session = new CodexSession(config({ bypassPermissions: bypass, asyncOutput: () => {}, workerNotify: () => ({}), workerWait }));
    ready(session);
    session.send("Train");
    session.receive(JSON.stringify({ id: 3, result: { turn: { id: "t1" } } }));
    session.receive(call(COORD, "t1").replace('"app_wait"', '"app_progress"'));
    expect(workerWait).toHaveBeenCalledWith(wait, !bypass, "app_progress");
    await session.core.close();
  });
});
