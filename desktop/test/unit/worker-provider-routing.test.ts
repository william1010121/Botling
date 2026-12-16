import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { coreProcessOptions } from "../../src/core/core-process";
import { Bot } from "../../src/core/bot";
import { AgyWorkers } from "../../src/core/agent/agy-workers";
import { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import { CodexSession, CodexThreads, type CodexOutput } from "../../src/core/agent/codex";
import { WorkerCore, type WorkerAdapter, type WorkerCoreFactory } from "../../src/core/worker-core";
import { BotSettingsView, WorkerRoute } from "../../src/contract/views-settings";
import { defaultWorkerModel } from "../../src/contract/worker-default-model";
import { applySetting, launchSettings, readSettings, writeSettings } from "../../src/core/settings";
import { mainProfile } from "../../src/core/store/workspace";
import { ProcessLedger } from "../../src/core/process/ledger";
import { tempDir, until } from "../helpers";

afterEach(() => vi.unstubAllEnvs());

const engines = ["claude", "codex", "agy"] as const;
const kinds = { claude: "claude-process", codex: "codex-thread", agy: "agy-acp" } as const;

for (const coordinator of engines) it(`${coordinator} dispatches the default or an explicit provider and model`, async () => {
  const file = join(tempDir("routes"), "settings.json");
  const profile = mainProfile(tempDir("route-owner"));
  mkdirSync(profile.storeDir, { recursive: true });
  const bot = new Bot({ profile, deferStartup: true, ledger: new ProcessLedger(join(profile.storeDir, "ledger.json")),
    launch: () => launchSettings(readSettings(file)), headConfig() { throw Error("unexpected spawn"); },
    prompts: () => ({ system: "", codexWorkerSystem: "", headsRule: "", wake: "", tidy: "", handoff: "", resume: "" }), emit() {}, log() {},
    approvalTimeoutMs: 100, idleMs: 60000, interruptGraceMs: 10 });
  const starts: unknown[] = [];
  const launchedEfforts: unknown[] = [];
  const adapters = [coordinator, ...engines.filter(engine => engine !== coordinator)].map((engine): WorkerAdapter => ({
    kind: kinds[engine], engine, steersRunning: false,
    prepare: request => ({ engineData: { model: request.model, effort: request.args.effort } }),
    start: record => { launchedEfforts.push(record.engineData.effort); starts.push([engine, record.engineData.model]); },
    recover: () => ({ state: "clean" }), stop: () => ({ cleaned: true }), answer() {}, async close() {},
  }));
  let core!: WorkerCore;
  const workerCore: WorkerCoreFactory = options => core = new WorkerCore({ ...options, adapters,
    store: { load: () => [], save() {} }, maxRunning: () => 100,
    workerRoute: () => launchSettings(readSettings(file)).workerRoutes?.[coordinator] });
  const home = tempDir("worker-entry");
  let call: (args: Record<string,unknown>) => Promise<unknown>;
  if (coordinator === "agy") {
    const workers = new AgyWorkers({ cwd: home, acpHome: home, sessionId: "owner", resume: false, command: "unused" },
      () => {}, () => {}, () => { throw Error("unexpected spawn"); }, workerCore);
    call = args => workers.tool("app_handoff", args);
  } else if (coordinator === "claude") {
    const workers = new ClaudeWorkers({ file:join(home,"workers.json"), ownerSessionId:()=>"owner", cwd:()=>home,
      subagentModel:()=>null, base:()=>null, core:workerCore },()=>{},()=>true,()=>{throw Error("unexpected spawn");});
    call = args => workers.tool("app_handoff",args);
  } else {
    const out: CodexOutput[] = [];
    const session = new CodexSession({ cwd:home, instructions:"test", workerInstructions:"worker", model:null,
      effort:null, workerModel:null, resumeThread:null, restoredWorkers:[], workerModels:()=>null, ownerSession:"owner",
      workerCore: options => workerCore(options, {}), asyncOutput:items=>out.push(...items) });
    session.start();
    session.receive(JSON.stringify({id:1,result:{}}));
    session.receive(JSON.stringify({id:2,result:{thread:{id:"coordinator"}}}));
    let sequence = 100;
    call = async args => {
      const id = ++sequence;
      out.push(...session.receive(JSON.stringify({id, method:"item/tool/call",params:{threadId:"coordinator",turnId:"turn",callId:String(id),tool:"app_handoff",arguments:args}})));
      const received = await until(()=>out.find(item=>item.kind==="write" && item.value.id===id));
      expect(received.kind==="write" && received.value.result).toMatchObject({success:true});
    };
  }
  const send = (args: Record<string,unknown>) => call({ instructions:"test", ...args });
  await send({});
  expect(starts.pop()).toEqual([coordinator, null]);
  for (const target of engines) {
    writeSettings(file, applySetting(readSettings(file), { key: "workerRoute", value: { coordinator, route: { engine: target, model: "selected" } } }));
    expect(core.isAdvertisedModel(target, "selected")).toBe(false);
    await send({});
    const other = engines.find(engine => engine !== target)!;
    await send({ engine: other });
    await send({ engine: other, model: "override" });
    await send({});
    expect(starts.splice(0)).toEqual([[target,"selected"],[other,null],[other,"override"],[target,"selected"]]);
  }
  const pages = {
    agy: { engine: "codex", model: "model-a", effort: "high" },
    claude: { engine: "codex", model: "model-b", effort: "low" },
    codex: { engine: "claude", model: "sonnet", effort: "medium" },
  } as const;
  for (const head of engines) writeSettings(file, applySetting(readSettings(file), {
    key: "workerRoute", value: { coordinator: head, route: pages[head] },
  }));
  const expected = pages[coordinator];
  await send({});
  await send({ model: "single", effort: "low" });
  await send({});
  expect(starts.splice(0)).toEqual([[expected.engine, expected.model], [expected.engine, "single"], [expected.engine, expected.model]]);
  expect(launchedEfforts.slice(-3)).toEqual([expected.effort, "low", expected.effort]);
  await send({ model: "single" });
  expect(starts.pop()).toEqual([expected.engine, "single"]);
  expect(launchedEfforts.at(-1)).toBeUndefined();
  await send({ model: expected.model });
  expect(launchedEfforts.at(-1)).toBe(expected.effort);
  await core.close();
  await bot.shutdown({ tidy: false });
});

it("validates effort against the destination and accepts a 3.2.3 route", () => {
  expect(WorkerRoute.safeParse({ engine: "agy", model: null }).success).toBe(true);
  for (const engine of engines) expect(WorkerRoute.safeParse({ engine, model: null, effort: "max" }).success).toBe(engine === "claude");
});

function agyCodexFixture() {
  const dir = tempDir("agy-codex"), profile = mainProfile(dir);
  mkdirSync(profile.storeDir,{recursive:true});
  vi.stubEnv("CODEX_HOME",dir);
  writeFileSync(join(dir,"models_cache.json"),JSON.stringify({models:[{slug:"gpt-6.2-sol",visibility:"list"}]}));
  const inputLog = join(dir,"input.jsonl");
  const settings = join(dir,"settings.json");
  writeSettings(settings, applySetting({}, {key:"workerRoute",value:{coordinator:"agy",route:{engine:"codex",model:"gpt-6.2-sol"}}}));
  const native = coreProcessOptions({ env: { BOTLING_AGENT:"fake", BOTLING_FAKE_CODEX:join(__dirname,"../fixtures/fake-codex.mjs") },
    dataDir:dir, outDir:dir, emit(){}, log(){}, node:null, sealer:null, app:undefined as never });
  const launches: { model: string | null; resume: boolean }[] = [];
  const openBot = () => new Bot({engineModels:async()=>({status:"ready",source:"test runtime",message:"Catalog",models:[{id:"runtime/CaseSensitive",name:"Preview",isDefault:false,efforts:null}]}),prompts: () => ({system:"test",codexWorkerSystem:"worker",headsRule:"",wake:"",tidy:"",handoff:"",resume:""}), profile,deferStartup:true,ledger:new ProcessLedger(join(dir,"ledger.json")),
    launch: () => launchSettings(readSettings(settings)), headConfig() {throw Error("unexpected Claude launch");},
    codexConfig(_p,c) {
      launches.push({ model:c.codexModel, resume:c.resume });
      const config = native.codexConfig!(_p,c,new CodexThreads(dir));
      return { ...config, env:{ ...config.env, FAKE_CODEX_INPUT:inputLog, FAKE_CODEX_LOG_MODEL:"1",
        FAKE_CODEX_STANDALONE_WORKER:"1", FAKE_CODEX_WORKER_GATE:join(dir,"finish"), FAKE_CODEX_REJECT_STEER:"deliver next run" } };
    }, codexWorkerInstructions: () => "Test worker", emit(){},log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10 });
  const bot = openBot();
  const reports: {id:string;text:string;run:number}[] = [];
  const make = () => new AgyWorkers({command:"unused",cwd:dir,acpHome:dir,sessionId:"owner",resume:true,model:"agy-head"},
    ()=>{}, (id,text,run)=>reports.push({id,text,run}), ()=>{throw Error("unexpected ACP launch");}, bot.workers.workerCore);
  const wire = (): {kind:string; text:string; thread:string}[] => existsSync(inputLog)
    ? readFileSync(inputLog,"utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  return { dir, settings, launches, bot, reports, make, wire, openBot };
}

it.each(["claude", "agy"] as const)("sends the %s head's Codex model and effort on the wire", async coordinator => {
  const { bot, settings, dir, reports, wire, make } = agyCodexFixture();
  writeFileSync(join(dir, "finish"), "");
  const routes = {
    claude: { engine: "codex", model: "gpt-6-luna", effort: "medium" },
    agy: { engine: "codex", model: "gpt-6.2-sol", effort: "high" },
  } as const;
  writeFileSync(join(dir, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6-luna", visibility: "list" }, { slug: "gpt-6.2-sol", visibility: "list" },
  ] }));
  writeSettings(settings, { workerRoutes: routes });
  const host = coordinator === "agy" ? make() : new ClaudeWorkers({
    file: join(dir, "workers.json"), ownerSessionId: () => "owner", cwd: () => dir,
    subagentModel: () => null, base: () => null, core: bot.workers.workerCore,
  }, () => {}, (id, text, run) => { reports.push({ id, text, run }); return true; }, () => { throw Error("unexpected native launch"); });
  const dispatch = async (args: { model?: string; effort?: string }) => {
    const receipt = await host.tool("app_handoff", { instructions: "probe", ...args }) as { task_id: string; run: number };
    expect(receipt).toMatchObject({ task_id: expect.any(String), run: 1 });
    await until(() => reports.some(row => row.id === receipt.task_id));
    const start = wire().filter(row => row.kind === "worker-start").at(-1)!;
    const turn = wire().find(row => row.thread === start.thread && row.kind === "turn-settings")!;
    const launched = { model: JSON.parse(start.text).model, effort: JSON.parse(turn.text).effort };
    const row = bot.workers.workerViews.get(receipt.task_id);
    expect(row).toBeDefined();
    // The ledger keeps handoff overrides. An inherited model is only materialized on the worker wire.
    if (row?.engineData.model !== undefined) expect(row.engineData.model).toBe(launched.model);
    if (row?.engineData.effort !== undefined) expect(row.engineData.effort).toBe(launched.effort);
    return launched;
  };
  try {
    const { model, effort } = routes[coordinator];
    const other = "gpt-6.2-astra";
    const prefs = BotSettingsView.parse(bot.configure({ codexWorkers: { model: other, effort: "low", fast: false } }));
    expect(prefs.codexWorkers?.model).toBe(other);
    const shown = defaultWorkerModel(coordinator, prefs.workerRoutes?.[coordinator], prefs);
    expect(shown).toMatchObject({ engine: "codex", model, workerModel: other });
    expect(await dispatch({})).toEqual({ model: shown.model, effort });
    expect(await dispatch({ model })).toEqual({ model, effort });
    const alias = coordinator === "claude" ? "Luna" : "Sol";
    expect(await dispatch({ model: alias })).toEqual({ model, effort });
    expect(await dispatch({ model: alias, effort: "xhigh" })).toEqual({ model, effort: "xhigh" });
    expect(await dispatch({ model: other })).toEqual({ model: other, effort: "low" });
    expect(await dispatch({ model: other, effort: "xhigh" })).toEqual({ model: other, effort: "xhigh" });
    writeSettings(settings, { workerRoutes: { [coordinator]: { engine: "codex", model: null, effort } } });
    const updated = bot.settingsView();
    const inherited = defaultWorkerModel(coordinator, updated.workerRoutes?.[coordinator], updated);
    expect(inherited).toMatchObject({ engine: "codex", model: other, workerModel: other });
    expect(await dispatch({})).toEqual({ model: inherited.model, effort });
    expect(await dispatch({ model: other })).toEqual({ model: other, effort });
    expect(await dispatch({ model })).toEqual({ model, effort: "low" });
    writeSettings(settings, { workerRoutes: { [coordinator]: { engine: "codex", model: alias, effort } } });
    // The foreign adapter already trims before checking for an exact advertised ID.
    expect(await dispatch({ model: alias })).toEqual({ model: alias, effort });
    expect(await dispatch({ model: ` ${alias} ` })).toEqual({ model: alias, effort });
    expect(await dispatch({ model })).toEqual({ model, effort: "low" });
  } finally { await host.close(); await bot.shutdown({ tidy: false }); }
});

it("treats a Codex short name as a literal ID at an Antigravity destination", async () => {
  const dir = tempDir("route-literal");
  vi.stubEnv("CODEX_HOME", dir);
  writeFileSync(join(dir, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-luna", visibility: "list" }] }));
  const starts: unknown[] = [];
  const host = new AgyWorkers({ command: "unused", cwd: dir, acpHome: dir, sessionId: "owner", resume: false, effort: "low" },
    () => {}, () => {}, config => {
      starts.push([config.model, config.effort]);
      return { start() {}, send() {}, answer() {}, async terminate() { return { killed: [], forced: false }; } };
    }, options => new WorkerCore({ ...options, workerRoute: () => ({ engine: "agy", model: "gpt-6-luna", effort: "high" }) }));
  try {
    await host.tool("app_handoff", { instructions: "probe", model: "Luna" });
    expect(starts).toEqual([["Luna", "low"]]);
  } finally { await host.close(); }
});

it("an Antigravity handoff steers a Codex worker, carries only unacknowledged words, and resumes its thread after restart", async () => {
  const { dir, settings, launches, bot, reports, make, wire } = agyCodexFixture();
  let host = make();
  try {
    const task = await host.tool("app_handoff",{instructions:"one"});
    const follow = (message:string) => host.tool("app_send_message",{task_id:task.task_id,run:1,message});
    await expect(follow("before handshake")).resolves.toMatchObject({run:1});
    const received = (kind:string, text:string) => wire().some(item => item.kind === kind && item.text === text);
    await until(()=>received("steer","before handshake"));
    await expect(follow("during the turn")).resolves.toMatchObject({run:1});
    await until(()=>received("steer","during the turn"));
    await expect(follow("deliver next run")).resolves.toMatchObject({run:1});
    await until(()=>received("rejected-steer","deliver next run"));
    expect(reports).toHaveLength(0);
    writeFileSync(join(dir,"finish"),"");
    await until(()=>reports.find(report=>report.run===1));
    expect(reports[0]!.text).toContain("before handshake | during the turn");
    expect(reports[0]).toMatchObject({id:task.task_id,text:expect.stringContaining("one")});
    expect(host.beginReport(task.task_id,1)).toBe(true);
    await host.tool("app_task_checkpoint",{task_id:task.task_id,run:1,outcome:"complete",evidence:"received"});
    const nextRun = async (after:number, message:string) => {
      await host.tool("app_send_message",{task_id:task.task_id,run:after,message});
      return until(()=>reports.find(report=>report.run===after+1));
    };
    // Keep this very adapter: its in-memory carry is what a successful or rejected acknowledgement changes.
    await nextRun(1,"two");
    expect(host.beginReport(task.task_id,2)).toBe(true);
    await host.tool("app_task_checkpoint",{task_id:task.task_id,run:2,outcome:"complete",evidence:"received"});
    await nextRun(2,"three");
    const inputs = wire().filter(item => item.kind === "worker" || item.kind === "turn").map(item => item.text);
    expect(inputs).toHaveLength(3);
    expect(inputs[1]).not.toMatch(/before handshake|during the turn/);
    expect(inputs[1]!.match(/deliver next run/g)).toHaveLength(1);
    expect(inputs[1]).toContain("two");
    expect(inputs[2]).toBe("three");
    expect(host.beginReport(task.task_id,3)).toBe(true);
    await host.tool("app_task_checkpoint",{task_id:task.task_id,run:3,outcome:"complete",evidence:"received"});
    await host.close();
    host = make();
    writeSettings(settings, {});
    expect(await nextRun(3,"four")).toMatchObject({id:task.task_id,text:expect.stringContaining("four")});
    const start = wire().find(line => line.kind.endsWith("-start"))!;
    expect(JSON.parse(start.text)).toMatchObject({model:"gpt-6.2-sol",sandbox:"workspace-write",approvalPolicy:"on-request",config:{"features.multi_agent":false}});
    expect(JSON.parse(start.text).tools).toContain("app_notify_owner");
    expect(JSON.parse(start.text).tools).not.toContain("app_handoff");
    expect(wire().filter(line => line.kind==="resume").map(line => line.thread)).toEqual([start.thread,start.thread,start.thread]);
    expect(launches).toEqual([{model:"gpt-6.2-sol",resume:false},...Array(3).fill({model:"gpt-6.2-sol",resume:true})]);
  } finally { await host.close(); await bot.shutdown({tidy:false}); }
});

it("uses the saved target Codex preferences on the wire beneath route and single-task overrides", async () => {
  const { dir, settings, bot, reports, make, wire } = agyCodexFixture();
  writeFileSync(join(dir,"finish"),"");
  bot.configure({ codexModel:"gpt-6-sol", efforts:{codex:"low",agy:"medium"}, codexWorkers:{model:"gpt-6.1-sol",effort:"high",fast:true} });
  const host = make();
  const route = (model:string|null) => writeSettings(settings, applySetting({}, {key:"workerRoute",value:{coordinator:"agy",route:{engine:"codex",model}}}));
  const launch = async (args: Record<string,unknown> = {}) => {
    const task = await host.tool("app_handoff",{instructions:"probe",...args});
    await until(()=>reports.some(report=>report.id===task.task_id));
    const lines = wire();
    const start = lines.filter(row=>row.kind==="worker-start").at(-1)!;
    const turn = lines.find(row=>row.thread===start.thread && row.kind==="turn-settings")!;
    const {model, serviceTier} = JSON.parse(start.text);
    return {model, serviceTier, ...JSON.parse(turn.text)};
  };
  try {
    route(null);
    expect(await launch()).toEqual({model:"gpt-6.1-sol",effort:"high",serviceTier:"priority"});
    await expect(host.tool("app_handoff",{engine:"codex",model:"runtime/CaseSensitive",instructions:"invalid",advertisedModel:true})).rejects.toThrow("Unknown Codex model");
    const catalog=await bot.botTool("app_list_models",{engine:"codex"}) as {engine:string;models:{id:string}[]};
    const fromPlugin={engine:"codex",model:catalog.models[0].id,instructions:"plugin request"};
    bot.turn={plugin:"example"} as NonNullable<Bot["turn"]>;
    try { await expect(host.tool("app_handoff",fromPlugin)).rejects.toThrow("Unknown Codex model"); }
    finally { bot.turn=null; }
    expect(await launch({engine:catalog.engine,model:catalog.models[0].id})).toMatchObject({model:"runtime/CaseSensitive"});
    route("gpt-6.2-sol");
    expect(await launch()).toEqual({model:"gpt-6.2-sol",effort:"high",serviceTier:"priority"});
    expect(await launch({model:"gpt-6.2-astra",effort:"medium"})).toEqual({model:"gpt-6.2-astra",effort:"medium",serviceTier:"priority"});
    route(null);
    expect(await launch()).toEqual({model:"gpt-6.1-sol",effort:"high",serviceTier:"priority"});
    bot.configure({codexWorkers:{model:null,effort:null,fast:false}});
    expect(await launch()).toEqual({model:"gpt-6-sol",effort:"low",serviceTier:"default"});
    bot.configure({codexWorkers:null});
    expect(await launch()).toEqual({model:"gpt-6-sol",effort:"low",serviceTier:null});
  } finally { await host.close(); await bot.shutdown({tidy:false}); }
});

it("a Codex coordinator receives a worker's report on a discovered Claude model, then an unavailable ACP launch fails without accepting another task", async () => {
  const dir = tempDir("codex-foreign"), profile = mainProfile(dir);
  mkdirSync(profile.storeDir,{recursive:true});
  const log = join(dir,"claude.jsonl");
  const out: CodexOutput[] = [];
  const settings = join(dir, "settings.json");
  // The original fixture had no launch settings and required ACP approval. Preserve that choice.
  writeSettings(settings, { agyBypassPermissions: false, workerRoutes: { codex: { engine: "claude", model: "provider-preview", effort: "max" } } });
  const bot = new Bot({ launch: () => launchSettings(readSettings(settings)), profile,deferStartup:true,ledger:new ProcessLedger(join(dir,"ledger.json")),
    prompts:()=>({system:"test",codexWorkerSystem:"worker",headsRule:"",wake:"",tidy:"",handoff:"",resume:""}),
    headConfig:(_p,c)=>({...c,cwd:dir,command:process.execPath,prefixArgs:[join(__dirname,"../fixtures/fake-claude.mjs")],allowedTools:[],env:{FAKE_CLAUDE_LOG:log}}),
    engineModels:async()=>({status:"ready",source:"test runtime",message:"Catalog",models:[{id:"provider-preview",name:"Preview",isDefault:false,efforts:null}]}),
    // Neon High names its level: it starts on effort high (contract/efforts.ts effortForModel), not the preset's none.
    agyConfig:(_p,c)=>{ expect(c).toMatchObject({worker:true,model:"gemini-4-neon-high",effort:"high",bypassPermissions:false}); throw Error("ACP unavailable in fixture"); },
    emit(){},log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10 });
  const session = new CodexSession({cwd:dir,instructions:"test",workerInstructions:"worker",model:"gpt-6.2-sol",effort:"xhigh",
    resumeThread:null,workerModel:null,restoredWorkers:[],ownerSession:"owner",workerCore:options => bot.workers.workerCore(options,{}),asyncOutput:items=>out.push(...items)});
  let seq=100;
  const dispatch = async (engine?:string, model?:string, effort?:string) => {
    const id = ++seq;
    out.push(...session.receive(JSON.stringify({id,method:"item/tool/call",params:{threadId:"coord",turnId:"t1",callId:String(id),tool:"app_handoff",arguments:{name:"check",instructions:"/say route verified",engine,model,effort}}})));
    const receipt = await until(()=>out.find(item=>item.kind==="write" && item.value.id===id));
    if(receipt.kind!=="write") throw Error("Missing tool receipt");
    return receipt.value.result as {success:boolean;contentItems:{text:string}[]};
  };
  try {
    session.start();
    session.receive(JSON.stringify({id:1,result:{}}));
    session.receive(JSON.stringify({id:2,result:{thread:{id:"coord"}}}));
    bot.configure({subagentModel:"sonnet",subagentEffort:"medium",efforts:{codex:"xhigh",claude:"low"}});
    const catalog=await bot.botTool("app_list_models",{engine:"claude"}) as {models:{id:string}[]};
    await expect(session.core.handoff("claude-process", {instructions:"plugin request",model:catalog.models[0].id},
      {plugin:"example",hash:"1234abcd"})).rejects.toThrow("Unknown model");
    const receipt = await dispatch();
    expect(receipt.success).toBe(true);
    const {task_id} = JSON.parse(receipt.contentItems[0]!.text);
    const result = await until(()=>out.find(item=>item.kind==="write" && item.value.method==="turn/start"));
    if(result.kind!=="write") throw Error("Missing report");
    const params = result.value.params as {threadId:string;toolOutput:{output:string}};
    expect(params.threadId).toBe("coord");
    expect(JSON.parse(params.toolOutput.output)).toMatchObject({task_id,engine:"claude",run:1,status:"completed",report:expect.stringContaining("route verified")});
    const args = JSON.parse(readFileSync(log,"utf8").trim()).args as string[];
    expect(args[args.indexOf("--model")+1]).toBe("provider-preview");
    expect(args[args.indexOf("--effort")+1]).toBe("max");
    expect(args).not.toContain("--dangerously-skip-permissions");
    const refused = await dispatch("agy","gemini-4-neon-high");
    expect(refused.success).toBe(false);
    expect(refused.contentItems[0]!.text).toContain("ACP unavailable in fixture");
    expect(session.core.all()).toHaveLength(1);
    writeSettings(settings, { agyBypassPermissions: false });
    expect((await dispatch("claude")).success).toBe(true);
    const savedArgs = await until(() => {
      const second = readFileSync(log,"utf8").trim().split("\n")[1];
      return second ? JSON.parse(second).args as string[] : undefined;
    });
    expect(savedArgs[savedArgs.indexOf("--model")+1]).toBe("sonnet");
    expect(savedArgs[savedArgs.indexOf("--effort")+1]).toBe("medium");
  } finally { await session.core.close(); await bot.shutdown({tidy:false}); }
});

it("keeps the native Claude subagent model through a worker route change and restart", async () => {
  const { bot, settings, openBot } = agyCodexFixture();
  const native = { claudeWorkers: "native", subagentModelDefault: "sonnet" };
  writeSettings(settings, native);
  bot.configure({ subagentModel: "sonnet" });
  const start = (owner: Bot) => owner.headRun.sessionStart(false, owner.prompts());
  try {
    expect(start(bot).subagentModel).toBe("sonnet");
    writeSettings(settings, applySetting(native, { key: "workerRoute", value: { coordinator: "claude", route: { engine: "codex", model: null } } }));
    expect(start(bot).subagentModel).toBe("sonnet");
    expect(launchSettings(readSettings(settings)).workerRoutes?.claude).toMatchObject({ engine: "codex" });
  } finally { await bot.shutdown({ tidy: false }); }
  const reopened = openBot();
  try { expect(start(reopened).subagentModel).toBe("sonnet"); }
  finally { await reopened.shutdown({ tidy: false }); }
});
