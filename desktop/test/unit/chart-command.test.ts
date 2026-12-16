// The real Core and head adapters with offline provider processes. Only ACP binary/helper attestation is stubbed.
import { afterEach, expect, it, vi } from "vitest";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Command, Event, ResultOf } from "../../src/contract";
import { coreProcessOptions } from "../../src/core/core-process";
import { Core } from "../../src/core/server";
import { RESTART_FILE } from "../../src/core/restart-continuation";
import { SWAP_FILE } from "../../src/core/hot-swap";
import { MAIN } from "../core-harness";
import { desktop, fakeCli, fakeCodex, tempDir, until } from "../helpers";

const runtime = vi.hoisted(() => ({ workers: true }));
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => runtime.workers }));
vi.mock("../../src/core/agent/agy-acp-verify", async (actual) => ({
  ...await actual<typeof import("../../src/core/agent/agy-acp-verify")>(), verifyAcpRuntime() {},
}));
vi.mock("../../src/core/agent/agy-mcp", async (actual) => ({
  ...await actual<typeof import("../../src/core/agent/agy-mcp")>(), verifyAgyFileHelper() {},
}));

const source = join(desktop, "common-skills", "bundled", "chart");
const built = join(desktop, "out", "common-skills", "bundled", "chart");
const index = readFileSync(join(source, "SKILL.md"), "utf8");
const catalogue = readFileSync(join(source, "references", "index.md"), "utf8");
const kit = readFileSync(join(source, "assets", "kit.css"), "utf8");
const gallery = readFileSync(join(source, "assets", "kit-gallery.html"), "utf8");
const lessons = readFileSync(join(source, "LESSONS.md"), "utf8");
const recipe = readFileSync(join(source, "references", "a102.md"), "utf8");
const figure = readFileSync(join(source, "assets", "fixtures", "a102.json"), "utf8");
const atlas = readFileSync(join(source, "assets", "fixtures", "a102-atlas.json"), "utf8");
const htmlIds = ["a103", "a104", "a105", "a106"];
const png = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKY52fTcuYAAAAAElFTkSuQmCC";
const cores: Core[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

interface ToolResult { isError: boolean; content: { text: string }[] }
interface Reading {
  type?: string;
  kind?: string;
  text?: string;
  tools?: string[];
  enabledTools?: string[];
  toolName?: string;
  images?: unknown[];
  permission?: string;
  invalidPermission?: string;
  recipe?: ToolResult;
  figure?: ToolResult;
  variant?: ToolResult;
  stale?: ToolResult;
  invalid?: ToolResult[];
  ordinary?: ToolResult;
  result?: ToolResult;
}

function harness(agyMode?: "direct" | "workers", copiedResources = false) {
  const dir = tempDir("chart-command");
  roots.push(dir);
  const wire = join(dir, "provider.jsonl");
  const acpHome = join(dir, "acp");
  const events: Event[] = [];
  let command: string | undefined;
  if (agyMode) {
    runtime.workers = agyMode !== "direct";
    command = join(dir, "agy");
    writeFileSync(command, `#!/bin/sh\nexec "${process.execPath}" "${join(desktop, "test", "fixtures", "chart-agy.mjs")}" "${wire}"\n`, { mode: 0o700 });
  }
  vi.stubEnv("FAKE_CLAUDE_INPUT", wire);
  vi.stubEnv("FAKE_CLAUDE_MODE", "resume");
  vi.stubEnv("FAKE_CLAUDE_LOG", join(dir, "claude.jsonl"));
  vi.stubEnv("FAKE_CODEX_INPUT", wire);
  const dataDir = join(dir, "data");
  const shadow = join(dataDir, "common-skills", "chart");
  mkdirSync(shadow, { recursive: true });
  writeFileSync(join(shadow, "SKILL.md"), "untrusted same-name chart");
  const resourcesDir = copiedResources ? join(dir, "Resources") : undefined;
  if (resourcesDir) {
    const target = join(resourcesDir, "common-skills", "bundled", "chart");
    mkdirSync(target, { recursive: true });
    cpSync(join(source, ".."), join(target, ".."), { recursive: true });
  }
  const options = coreProcessOptions({
    dataDir, outDir: join(desktop, "out"), resourcesDir, node: null, app: null, sealer: null,
    env: { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_FAKE_CODEX: fakeCodex, BOTLING_AGY_ACP_PATH: "",
      BOTLING_BUILTIN_PLUGINS: join(dir, "unrelated-plugins"), BOTLING_ROUTINE_TICK_MS: "0", BOTLING_QUIT_TIDY_MS: "0" },
    emit(message) { if ("event" in message) events.push(message.event); },
    log() {},
  });
  const makeCore = () => new Core({
    ...options, plugins: null,
    ...(command ? { agyConfig: (_profile, config) => ({ ...config, command, transport: "acp", acpHome }) } : {}),
  });
  let core = makeCore();
  cores.push(core);
  const reopen = async (handover: string, edit?: (snapshot: string) => string) => {
    await core.shutdown();
    cores.splice(cores.indexOf(core), 1);
    const path = join(dataDir, handover);
    const snapshot = readFileSync(path, "utf8");
    if (edit) writeFileSync(path, edit(snapshot));
    core = makeCore();
    cores.push(core);
    return snapshot;
  };
  const call = async <C extends Command>(cmd: C) => await core.handle(cmd, new AbortController().signal) as ResultOf<C["type"]>;
  const send = (text: string, extra: Partial<Pick<Extract<Command, { type: "chat.send" }>, "replyTo" | "to">> = {}) =>
    call({ type: "chat.send", botId: MAIN, text, ...extra });
  // The fake child appends lines while the test polls: a line not yet ended by "\n" is left for the next read.
  const readings = (): Reading[] => {
    if (!existsSync(wire)) return [];
    const text = readFileSync(wire, "utf8");
    return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map(line => JSON.parse(line));
  };
  const done = async (turnId: string | null) => {
    expect(turnId).toBeTruthy();
    return until(() => events.find(event => event.type === "turn.finished" && event.turnId === turnId),
      { what: "the core’s turn.finished event" });
  };
  const say = async (text: string, extra?: Parameters<typeof send>[1]) => {
    const result = await send(text, extra);
    expect(await done(result.turnId)).toMatchObject({ status: "done" });
    return result;
  };
  return { dataDir, get core() { return core; }, reopen, dir, call, send, say, done, readings, acpHome, events, resourcesDir };
}

function exactIndex(text: string | undefined, request: string) {
  expect(text?.split(index)).toHaveLength(2);
  expect(text?.indexOf(index)).toBeLessThan(text?.lastIndexOf(request) ?? -1);
  expect(text).not.toContain(recipe);
  expect(text).not.toContain(figure);
}

it.each(["claude", "codex"] as const)("delivers /chart on %s's wire, without altering the user row or the next turn", async engine => {
  const h = harness();
  await h.call({ type: "heads.set", botId: MAIN, engines: [engine] });
  const prior = await h.say("earlier question");
  const earlier = (await h.call({ type: "chat.snapshot", botId: MAIN })).chat?.messages.find(row => row.role === "user");
  expect(prior.turnId).toBeTruthy();
  expect(earlier?.id).toBeTruthy();
  await h.call({ type: "files.data", botId: MAIN, name: "chart-input.png", base64: png });
  const request = "/chart a102 draw the frequency bins";
  await h.say(request, { replyTo: earlier?.id, to: engine });
  const input = h.readings().find(row => row.text?.includes(request) && (engine === "claude" || row.kind === "turn"));
  exactIndex(input?.text, request);
  expect(input?.text).not.toContain(catalogue);
  expect(input?.text).toContain("Replying to what I said earlier");
  expect(input?.text).toContain("chart-input");
  const snapshot = await h.call({ type: "chat.snapshot", botId: MAIN });
  const user = snapshot.chat?.messages.find(row => row.text === request);
  expect(user).toMatchObject({ role: "user", text: request, replyTo: earlier?.id, attachments: [expect.any(Object)] });
  if (engine === "claude") {
    expect(input?.images).toEqual(["image/png"]);
    const launch = JSON.parse(readFileSync(join(h.dir, "claude.jsonl"), "utf8").trim().split("\n")[0]!);
    const wrapper = launch.args.find((arg: string) => arg === join(built, ".."));
    expect(wrapper).toBeTruthy();
    const manifest = JSON.parse(readFileSync(join(wrapper, ".claude-plugin", "plugin.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "botling-bundled", skills: ["./chart"] });
    const mounted = join(wrapper, manifest.skills[0]);
    expect(realpathSync.native(mounted)).toBe(realpathSync.native(built));
    expect(readFileSync(join(mounted, "references", "a102.md"), "utf8")).toBe(recipe);
    expect(readFileSync(join(mounted, "assets", "fixtures", "a102.json"), "utf8")).toBe(figure);
  } else {
    expect(h.readings().find(row => row.kind === "images")?.text).toContain("chart-input");
  }
  for (const plain of ["plain after chart", "> /chart a102", "`/chart`", "/charts a102", "mention /chart"]) await h.say(plain);
  for (const plain of ["plain after chart", "> /chart a102", "`/chart`", "/charts a102", "mention /chart"]) {
    expect(h.readings().find(row => row.text?.includes(plain))?.text).not.toContain(index);
  }
  await h.say("/chart");
  const bare = h.readings().findLast(row => row.text?.includes("Keep the groups and IDs."));
  exactIndex(bare?.text, "/chart");
  expect(bare?.text).toContain(catalogue);
});

it.each(["direct", "workers"] as const)("uses only the scoped existing MCP reader in AGY %s", async mode => {
  const h = harness(mode);
  await h.call({ type: "heads.set", botId: MAIN, engines: ["agy"] });
  await h.call({ type: "files.data", botId: MAIN, name: "chart-input.png", base64: png });
  const request = "/chart a103 chart scoped CHART-HOLD";
  const first = await h.send(request, { to: "agy" });
  const firstCalls = await until(() => h.readings().find(row => row.type === "calls"), { what: "the child's scoped MCP calls" });
  const toolName = mode === "direct" ? "read_file" : "app_component_usage";
  expect(firstCalls).toMatchObject({ toolName, permission: "allow", invalidPermission: "deny",
    wrappedPermission: "allow", conflictingPermission: "deny",
    recipe: { isError: false, content: [{ text: recipe }] },
    figure: { isError: false, content: [{ text: figure }] },
    variant: { isError: false, content: [{ text: atlas }] },
  });
  const htmlSamples = h.readings().filter(row => row.type === "html-sample");
  expect(htmlSamples).toHaveLength(2 * htmlIds.length + 4);
  expect(htmlSamples.find(row => row.kind === "catalogue:index")?.result).toMatchObject({
    isError: false, content: [{ text: catalogue }],
  });
  expect(htmlSamples.find(row => row.kind === "kit:css")?.result).toMatchObject({
    isError: false, content: [{ text: kit }],
  });
  expect(htmlSamples.find(row => row.kind === "kit:gallery")?.result).toMatchObject({
    isError: false, content: [{ text: gallery }],
  });
  expect(htmlSamples.find(row => row.kind === "lessons:chart")?.result).toMatchObject({
    isError: false, content: [{ text: lessons }],
  });
  for (const id of htmlIds) {
    for (const [kind, path] of [["recipe", `references/${id}.md`], ["fixture", `assets/fixtures/${id}.html`]]) {
      expect(htmlSamples.find(row => row.kind === `${kind}:${id}`)?.result).toMatchObject({
        isError: false, content: [{ text: readFileSync(join(source, path), "utf8") }],
      });
    }
  }
  if (mode === "direct") expect(firstCalls).toMatchObject({
    aliasPermission: "allow", wrappedAliasPermission: "allow", aliasConflictPermission: "deny",
    aliasResult: { isError: false, content: [{ text: recipe }] },
    aliasConflictResult: { isError: true },
  });
  expect(firstCalls.invalid).toHaveLength(7);
  expect(firstCalls.invalid?.every(result => result.isError)).toBe(true);
  const init = h.readings().find(row => row.type === "session");
  expect(init?.enabledTools).toEqual(["finish", "read_file"]);
  expect(init?.tools?.includes("read_file")).toBe(mode === "direct");
  if (mode === "direct") expect(firstCalls.ordinary).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("approval") }] });
  else expect(firstCalls.ordinary?.isError).toBe(false);
  const input = h.readings().find(row => row.type === "prompt" && row.text?.includes(request));
  exactIndex(input?.text, request);
  expect(input?.images).toEqual([{ type: "image", mimeType: "image/png" }]);
  const mounted = join(h.acpHome, "config", "skills", "chart");
  expect(readFileSync(join(mounted, "SKILL.md"), "utf8")).toBe(index);
  expect(readFileSync(join(mounted, "references", "a102.md"), "utf8")).toBe(recipe);
  expect(readFileSync(join(mounted, "assets", "fixtures", "a102.json"), "utf8")).toBe(figure);

  const second = await h.send("/chart a102 queued second");
  const plain = await h.send("plain turn after chart");
  expect(h.readings().filter(row => row.type === "prompt")).toHaveLength(1);
  if (!first.turnId) throw new Error("Missing chart turn.");
  await h.call({ type: "turn.stop", botId: MAIN, turnId: first.turnId });
  expect(await h.done(second.turnId)).toMatchObject({ status: "done" });
  expect(await h.done(plain.turnId)).toMatchObject({ status: "done" });
  const log = h.readings();
  const secondCalls = log.filter(row => row.type === "calls")[1];
  expect(secondCalls).toMatchObject({ recipe: { isError: false }, stale: { isError: true } });
  expect(log.find(row => row.type === "stale")?.result?.isError).toBe(true);
  exactIndex(log.find(row => row.text?.includes("queued second"))?.text, "/chart a102 queued second");
  expect(log.find(row => row.text?.includes("plain turn after chart"))?.text).not.toContain(index);
});

it("keeps hook decisions, rejects a missing or symlinked index, and never expands a hook-created slash", async () => {
  const h = harness(undefined, true);
  const hook = vi.spyOn(h.core.plugins, "beforeSend");
  hook.mockResolvedValueOnce({ stoppedBy: "fixture" });
  expect(await h.send("/chart a102 stopped")).toMatchObject({ turnId: null, stoppedBy: "fixture" });
  hook.mockResolvedValueOnce({ send: "/chart a102 injected by hook" });
  await h.say("ordinary hook rewrite");
  expect(h.readings().find(row => row.text?.includes("injected by hook"))?.text).not.toContain(index);
  hook.mockResolvedValueOnce({ send: "adjusted chart input" });
  await h.say("/chart a102 original request");
  exactIndex(h.readings().find(row => row.text?.includes("adjusted chart input"))?.text, "adjusted chart input");
  const indexPath = join(h.resourcesDir!, "common-skills", "bundled", "chart", "SKILL.md");
  rmSync(indexPath);
  await expect(h.send("/chart missing assets")).rejects.toThrow("bundled chart skill is missing");
  symlinkSync(join(source, "SKILL.md"), indexPath);
  await expect(h.send("/chart symlinked assets")).rejects.toThrow("bundled chart skill is missing");
});

it("supplies the chart index on durable chat replay and refuses symlinked second-level resources on the wire", async () => {
  const h = harness("direct", true);
  await h.call({ type: "heads.set", botId: MAIN, engines: ["agy"] });
  const ids = { turnId: randomUUID(), messageId: randomUUID(), userId: randomUUID() };
  const request = "/chart a102 queued by the daemon";
  const target = join(h.resourcesDir!, "common-skills", "bundled", "chart", "references", "a102.md");
  rmSync(target);
  symlinkSync(join(source, "references", "a102.md"), target);
  expect(h.core.serverUserLine(MAIN, { id: ids.userId, text: request, time: new Date().toISOString(), to: "agy" })).toBe(true);
  const sent = await h.core.serverSend(MAIN, request, { to: "agy" }, ids);
  expect(sent.turnId).toBe(ids.turnId);
  expect(await h.done(sent.turnId)).toMatchObject({ status: "done" });
  exactIndex(h.readings().find(row => row.type === "prompt")?.text, request);
  expect(h.readings().find(row => row.type === "calls")).toMatchObject({
    recipe: { isError: true, content: [{ text: expect.stringContaining("bundled chart resource") }] },
    figure: { isError: false, content: [{ text: figure }] },
  });
  expect((await h.call({ type: "chat.snapshot", botId: MAIN })).chat?.messages.filter(row => row.text === request)).toHaveLength(1);
});

it.each(["restart", "swap"] as const)("recreates chart access for active and queued turns after a Core %s", async kind => {
  const h = harness("workers");
  await h.call({ type: "heads.set", botId: MAIN, engines: ["agy"] });
  const first = await h.send("/chart a102 active CHART-HOLD");
  await until(() => h.core.bots.get(MAIN)?.turn?.reply.text.includes("Offline chart fixture."),
    { what: "provider reply before the checkpoint" });
  const queued = await h.send("/chart a102 queued during handover");
  await h.send("ordinary queued during handover");
  expect(first.turnId).not.toBe(queued.turnId);
  const before = h.readings().find(row => row.type === "prompt")?.text;
  const oldPrefix = /chart:[a-f0-9-]+:/.exec(before ?? "")?.[0];
  expect(oldPrefix).toBeTruthy();
  if (kind === "restart") h.core.prepareRestart();
  else expect(await h.core.drainForSwap(0, 0)).toMatchObject({ interrupted: [MAIN] });
  const snapshot = await h.reopen(kind === "restart" ? RESTART_FILE : SWAP_FILE);
  expect(snapshot).not.toContain(oldPrefix);
  expect(JSON.parse(snapshot).entries).toContainEqual(expect.objectContaining({
    botId: MAIN, engine: "agy", continue: true, chart: "recipe",
    queued: [expect.objectContaining({ chart: "recipe" }), expect.not.objectContaining({ chart: expect.anything() })],
  }));
  const prompts = await until(() => {
    const log = h.readings();
    const ordinary = log.findIndex(row => row.type === "stale");
    return ordinary < 0 ? undefined : log.slice(0, ordinary).filter(row => row.type === "prompt");
  }, { what: "the queued ordinary prompt's stale selector probe" });
  expect(prompts).toHaveLength(4);
  expect(prompts[1]?.text).toContain(index);
  exactIndex(prompts[2]?.text, "/chart a102 queued during handover");
  expect(prompts[3]?.text).toContain("ordinary queued during handover");
  expect(prompts[3]?.text).not.toContain(index);
  for (const prompt of prompts.slice(1, 3)) {
    expect(prompt.text).toMatch(/chart:[a-f0-9-]+:recipe:<ID>/);
    expect(prompt.text).not.toContain(oldPrefix);
  }
  expect(h.readings().filter(row => row.type === "calls").slice(1)).toEqual([
    expect.objectContaining({ recipe: { isError: false, content: [{ type: "text", text: recipe }] }, stale: { isError: true, content: expect.any(Array) } }),
    expect.objectContaining({ recipe: { isError: false, content: [{ type: "text", text: recipe }] }, stale: { isError: true, content: expect.any(Array) } }),
  ]);
});

it.each(["pending", "active and pending"] as const)("reports a missing index for %s chart work without dropping later swap messages", async work => {
  const h = harness("workers", true);
  await h.call({ type: "heads.set", botId: MAIN, engines: ["agy"] });
  if (work === "pending") {
    await h.say("/chart a102 before swap");
    h.core.bots.get(MAIN)!.holdForSwap(true);
  } else {
    await h.send("/chart a102 active CHART-HOLD");
    await until(() => h.core.bots.get(MAIN)?.turn?.reply.text.includes("Offline chart fixture."),
      { what: "the active chart response before swap" });
  }
  await h.send("/chart a102 pending before swap");
  await h.send("first ordinary message after the missing chart");
  await h.send("second ordinary message after the missing chart");
  await h.core.drainForSwap(0, 0);
  await h.reopen(SWAP_FILE, snapshot => {
    rmSync(join(h.resourcesDir!, "common-skills", "bundled", "chart", "SKILL.md"));
    return snapshot;
  });

  const chat = await h.call({ type: "chat.snapshot", botId: MAIN });
  const errors = chat.chat?.messages.filter(row => row.text.includes("The bundled chart skill is missing or unreadable."));
  expect(errors).toHaveLength(work === "pending" ? 1 : 2);
  expect(existsSync(join(h.dataDir, SWAP_FILE))).toBe(false);
  const replay = await until(() => {
    const rows = h.readings();
    return rows.filter(row => row.type === "stale").length === 2 ? rows : undefined;
  }, { what: "the two ordinary prompts' stale-selector probes" });
  const prompts = replay.filter(row => row.type === "prompt").slice(1);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]?.text).toMatch(/^first ordinary message after the missing chart$/m);
  expect(prompts[1]?.text).toMatch(/^second ordinary message after the missing chart$/m);
  for (const prompt of prompts) {
    expect(prompt.text).not.toContain(index);
    expect(prompt.text).not.toContain("use the Botling MCP tool");
  }
  expect(replay.filter(row => row.type === "stale").map(row => row.result?.isError)).toEqual([true, true]);
});

it("keeps the restart journal's explicit resend available after chart resources return", async () => {
  const h = harness("workers", true);
  await h.call({ type: "heads.set", botId: MAIN, engines: ["agy"] });
  await h.say("/chart a102 before restart");
  h.core.bots.get(MAIN)!.holdForSwap(true);
  const queued = await h.send("/chart a102 queued for resend");
  const ordinary = await h.send("ordinary queued for resend");
  h.core.prepareRestart();
  const skill = join(h.resourcesDir!, "common-skills", "bundled", "chart", "SKILL.md");
  await h.reopen(RESTART_FILE, snapshot => {
    rmSync(skill);
    return snapshot;
  });

  const chat = await h.call({ type: "chat.snapshot", botId: MAIN });
  const paused = chat.chat?.messages.find(row => row.text.includes("Restart continuation paused"));
  expect(paused?.choices).toEqual([expect.objectContaining({ label: "Send them now" })]);
  expect(h.readings().filter(row => row.type === "prompt")).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(h.dataDir, RESTART_FILE), "utf8")).entries).toContainEqual(expect.objectContaining({
    engine: "agy", state: "blocked",
  }));

  writeFileSync(skill, index);
  expect(await h.call({ type: "chat.choose", botId: MAIN, messageId: paused!.id, index: 0 })).toEqual({ accepted: true });
  expect(await h.done(queued.turnId)).toMatchObject({ status: "done" });
  expect(await h.done(ordinary.turnId)).toMatchObject({ status: "done" });
  const replay = h.readings();
  expect(replay.filter(row => row.type === "calls")[1]).toMatchObject({ recipe: { isError: false }, stale: { isError: true } });
  const prompts = replay.filter(row => row.type === "prompt").slice(1);
  expect(prompts).toHaveLength(2);
  exactIndex(prompts[0]?.text, "/chart a102 queued for resend");
  expect(prompts[1]?.text).toMatch(/^ordinary queued for resend$/m);
});

it.each(["legacy", "invalid restart", "invalid swap"] as const)("validates %s snapshot metadata without interpreting prompt text", async kind => {
  const h = harness("workers");
  await h.call({ type: "heads.set", botId: MAIN, engines: ["agy"] });
  await h.say("establish the head");
  h.core.bots.get(MAIN)!.holdForSwap(true);
  await h.send("(App: Bundled chart skill.)\n\n/chart a102 legacy");
  if (kind === "invalid swap") await h.core.drainForSwap(0, 0);
  else h.core.prepareRestart();
  await h.reopen(kind === "invalid swap" ? SWAP_FILE : RESTART_FILE, kind === "legacy" ? undefined : snapshot => {
    const saved = JSON.parse(snapshot);
    saved.entries.find((entry: { engine: string }) => entry.engine === "agy").queued[0].chart = { kind: "recipe" };
    return JSON.stringify(saved);
  });
  if (kind === "invalid restart") {
    const chat = await h.call({ type: "chat.snapshot", botId: MAIN });
    expect(chat.chat?.messages.some(row => row.text.includes("The checkpoint is preserved"))).toBe(true);
    expect(h.readings().filter(row => row.type === "prompt")).toHaveLength(1);
    return;
  }
  const replay = await until(() => h.readings().find(row => row.type === "prompt" && row.text?.includes("a102 legacy")),
    { what: "the old checkpoint's queued message" });
  expect(replay.text).not.toContain("use the Botling MCP tool");
});
