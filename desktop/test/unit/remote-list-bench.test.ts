// Measurement only (bench/phone-list/README.md), skipped unless LIST_BENCH=1: a core with data shaped like a
// busy real host, and what one bot list read of it costs. Prints sizes, counts and times only.
import { mkdirSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ResultOf } from "../../src/contract";
import { coreProcessOptions } from "../../src/core/core-process";
import { Core } from "../../src/core/server";
import { fakeCli, tempDir } from "../helpers";

const BOTS = 76, WORKERS = 25, PARENT_EVERY = 15;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");

function seed(): string {
  const dir = tempDir("list-bench");
  const rows: Record<string, unknown>[] = [];
  const now = Date.now() / 1000 - 978307200;
  const id = (n: number) => `0000${n}`.slice(-4) + "BBBB-0000-4000-8000-000000000000";
  for (let n = 0; n < BOTS; n++) {
    const folder = join(dir, "folders", `project-${n}`);
    mkdirSync(folder, { recursive: true });
    rows.push({ id: id(n), name: `project-${n}`, folder: pathToFileURL(`${folder}/`).toString(), avatar: "circle",
      ...(n % PARENT_EVERY === 1 ? { parent: id(n - 1), createdAt: Date.now() } : {}) });
    const store = join(dir, "projects", id(n));
    mkdirSync(store, { recursive: true });
    const big = n % 10 === 0;
    const chat = Array.from({ length: big ? 500 : 200 }, (_, i) => ({ id: `L${n}-${i}-aaaaaaaa`, role: i % 2 ? "bot" : "user",
      text: "word ".repeat(big ? 1200 : 200), date: now - 100_000 + i }));
    writeFileSync(join(store, "chat.json"), JSON.stringify(chat));
    const workers = Array.from({ length: WORKERS }, (_, i) => ({
      id: `toolu_${n}_${i}_abcdefghijklmnopqrstuv`, description: "Look into one thing", prompt: "brief ".repeat(900), result: "done ".repeat(1700),
      status: i === WORKERS - 1 && n % 2 ? "running" : "completed", background: true, startedAt: now - 5000 + i, endedAt: now - 4000 + i, type: "general-purpose",
      runtime: { engine: "codex" }, model: "some-model-name", group: "one job", stepCount: 30, toolCount: 20, outputTokenCounters: { [`thread:${n}:${i}`]: 12_000 },
    }));
    writeFileSync(join(store, "subagents.json"), JSON.stringify({ format: "botling-subagents-v2", subagents: workers }));
  }
  writeFileSync(join(dir, "projects.json"), JSON.stringify(rows));
  return dir;
}

async function profile(run: () => void): Promise<Array<[string, number]>> {
  const session = new Session();
  session.connect();
  const post = <T>(method: string, params?: object) => new Promise<T>((resolve, reject) => session.post(method, params, (error, result) => error ? reject(error) : resolve(result as T)));
  await post("Profiler.enable");
  await post("Profiler.setSamplingInterval", { interval: 100 });
  await post("Profiler.start");
  run();
  const { profile } = await post<{ profile: { nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number } }>; samples: number[]; timeDeltas: number[] } }>("Profiler.stop");
  session.disconnect();
  const self = new Map<number, number>();
  profile.samples.forEach((node, i) => self.set(node, (self.get(node) ?? 0) + (profile.timeDeltas[i] ?? 0)));
  const by = new Map<string, number>();
  for (const node of profile.nodes) {
    const key = `${node.callFrame.functionName || "(anonymous)"} ${node.callFrame.url.split("/desktop/").pop()}:${node.callFrame.lineNumber + 1}`;
    by.set(key, (by.get(key) ?? 0) + (self.get(node.id) ?? 0) / 1000);
  }
  const parent = new Map<number, number>();
  for (const node of profile.nodes as Array<{ id: number; children?: number[] }>) for (const child of node.children ?? []) parent.set(child, node.id);
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const chains = new Map<string, number>();
  for (const [id, us] of self) {
    const name = nodes.get(id)!.callFrame.functionName;
    if (!/^(readFileSync|stat|readFileUtf8|settingsView|defaults|byNative)$/.test(name)) continue;
    const stack: string[] = [];
    for (let at: number | undefined = id; at !== undefined && stack.length < 9; at = parent.get(at)) stack.push(nodes.get(at)!.callFrame.functionName || "?");
    chains.set(stack.join("<"), (chains.get(stack.join("<")) ?? 0) + us / 1000);
  }
  for (const [chain, ms] of [...chains].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log("BENCH chain ms per read", (ms / 25).toFixed(2), chain);
  return [...by].sort((a, b) => b[1] - a[1]).slice(0, 25);
}

describe.skipIf(process.env.LIST_BENCH !== "1")("bot list bench", () => {
  let core: Core | undefined;
  afterAll(async () => { await core?.shutdown(); });

  it("measures one bot list read", async () => {
    const dir = seed();
    const base = coreProcessOptions({
      env: { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0",
        BOTLING_ROUTINE_TICK_MS: "0", BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      dataDir: dir, outDir: join(dir, "unused-out"), emit: () => undefined, log: () => undefined, node: null, sealer: null, app: null,
    });
    core = new Core({ ...base, plugins: null });
    const ask = (extra: Record<string, unknown>) => core!.handle({ type: "chat.snapshot", botsOnly: true, ...extra } as never, new AbortController().signal) as Promise<ResultOf<"chat.snapshot">>;
    const first = await ask({});
    const have = { haveComponents: first.componentsStamp };
    // CPU time and the owner-facts reads of one list: they hold on a loaded host, wall time does not.
    const agents = (core as unknown as { coreAgents: { botFacts(id: string): unknown } }).coreAgents;
    const facts = vi.spyOn(agents, "botFacts");
    core.snapshot(undefined, first.componentsStamp, true);
    const factReads = facts.mock.calls.length;
    facts.mockRestore();
    const before = process.cpuUsage();
    for (let i = 0; i < 100; i++) core.snapshot(undefined, first.componentsStamp, true);
    const used = process.cpuUsage(before);
    console.log("BENCH cpu", JSON.stringify({ cpuMsPerList: +((used.user + used.system) / 100_000).toFixed(1), ownerFactReadsPerList: factReads }));
    const timed = async (extra: Record<string, unknown>) => {
      const runs: number[] = [], encode: number[] = [], parse: number[] = [];
      let text = "";
      for (let i = 0; i < 25; i++) {
        let at = performance.now(); const answer = await ask({ ...have, ...extra }); runs.push(performance.now() - at);
        at = performance.now(); text = JSON.stringify(answer); encode.push(performance.now() - at);
        at = performance.now(); JSON.parse(text); parse.push(performance.now() - at);
      }
      return { runMs: +median(runs).toFixed(1), encodeMs: +median(encode).toFixed(1), parseMs: +median(parse).toFixed(1), bytes: Buffer.byteLength(text), answer: JSON.parse(text) as { bots: Record<string, unknown>[] } };
    };
    const whole = await timed({});
    const fields = new Map<string, number>(), rowFields = new Map<string, number>();
    let rowCount = 0;
    for (const bot of whole.answer.bots) {
      for (const [key, value] of Object.entries(bot)) fields.set(key, (fields.get(key) ?? 0) + size(value) + key.length + 4);
      for (const row of (bot.subagentRows ?? []) as object[]) { rowCount++; for (const [key, value] of Object.entries(row)) rowFields.set(key, (rowFields.get(key) ?? 0) + size(value) + key.length + 4); }
    }
    const top = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 10);
    console.log("BENCH whole", JSON.stringify({ bots: whole.answer.bots.length, rows: rowCount, runMs: whole.runMs, encodeMs: whole.encodeMs, parseMs: whole.parseMs, bytes: whole.bytes, fields: top(fields), rowFields: top(rowFields) }));
    for (const [name, ms] of await profile(() => { for (let i = 0; i < 25; i++) core!.snapshot(undefined, first.componentsStamp, true); })) console.log("BENCH self ms per read", (ms / 25).toFixed(2), name);
    expect(whole.answer.bots.length).toBeGreaterThan(70);
  }, 120_000);
});
