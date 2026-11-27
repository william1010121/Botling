import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Bot } from "../../src/core/bot";
import { AgyWorkers } from "../../src/core/agent/agy-workers";
import { ClaudeWorkers } from "../../src/core/agent/claude-workers";
import { CodexSession, CodexThreads, type CodexOutput } from "../../src/core/agent/codex";
import { WorkerCore, type WorkerAdapter, type WorkerCoreFactory } from "../../src/core/worker-core";
import { applySetting, launchSettings, readSettings, writeSettings } from "../../src/core/settings";
import { mainProfile } from "../../src/core/store/workspace";
import { ProcessLedger } from "../../src/core/process/ledger";
import { tempDir, until } from "../helpers";

afterEach(() => vi.unstubAllEnvs());

const engines = ["claude", "codex", "agy"] as const;
const kinds = { claude: "claude-process", codex: "codex-thread", agy: "agy-acp" } as const;

for (const coordinator of engines) it(`${coordinator} dispatches the default or an explicit provider and model`, async () => {
  const file = join(tempDir("routes"), "settings.json");
  const starts: unknown[] = [];
  const adapters = [coordinator, ...engines.filter(engine => engine !== coordinator)].map((engine): WorkerAdapter => ({
    kind: kinds[engine], engine, steersRunning: false,
    prepare: request => ({ engineData: { model: request.model } }),
    start: record => { starts.push([engine, record.engineData.model]); },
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
    await send({});
    const other = engines.find(engine => engine !== target)!;
    await send({ engine: other });
    await send({ engine: other, model: "override" });
    await send({});
    expect(starts.splice(0)).toEqual([[target,"selected"],[other,null],[other,"override"],[target,"selected"]]);
  }
  await core.close();
});

it("an Antigravity handoff starts the configured Codex executable, delivers its report and resumes the same task", async () => {
  const dir = tempDir("agy-codex"), profile = mainProfile(dir);
  mkdirSync(profile.storeDir,{recursive:true});
  vi.stubEnv("CODEX_HOME",dir);
  writeFileSync(join(dir,"models_cache.json"),JSON.stringify({models:[{slug:"gpt-6.2-sol",visibility:"list"}]}));
  const inputLog = join(dir,"input.jsonl");
  const settings = join(dir,"settings.json");
  writeSettings(settings, applySetting({}, {key:"workerRoute",value:{coordinator:"agy",route:{engine:"codex",model:"gpt-6.2-sol"}}}));
  const launches: { model: string | null; resume: boolean }[] = [];
  const bot = new Bot({prompts: () => ({system:"test",codexWorkerSystem:"worker",headsRule:"",wake:"",tidy:"",handoff:"",resume:""}), profile,deferStartup:true,ledger:new ProcessLedger(join(dir,"ledger.json")),
    launch: () => launchSettings(readSettings(settings)), headConfig() {throw Error("unexpected Claude launch");},
    codexConfig(_p,c) {
      launches.push({ model:c.codexModel, resume:c.resume });
      return { command:process.execPath, prefixArgs:[join(__dirname,"../fixtures/fake-codex.mjs")],
        env:{FAKE_CODEX_INPUT:inputLog,FAKE_CODEX_LOG_MODEL:"1",FAKE_CODEX_WORKER_GATE:join(dir,"finish")}, cwd:dir,sessionId:c.sessionId,resume:c.resume,threads:new CodexThreads(dir),instructions:c.systemPrompt,workerInstructions:null };
    }, codexWorkerInstructions: () => "Test worker", emit(){},log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10 });
  const reports: {id:string;text:string;run:number}[] = [];
  const make = () => new AgyWorkers({command:"unused",cwd:dir,acpHome:dir,sessionId:"owner",resume:true,model:"agy-head"},
    ()=>{}, (id,text,run)=>reports.push({id,text,run}), ()=>{throw Error("unexpected ACP launch");}, bot.workers.workerCore);
  let host = make();
  try {
    const task = await host.tool("app_handoff",{instructions:"one"});
    const follow = (message:string) => host.tool("app_send_message",{task_id:task.task_id,run:1,message});
    await expect(follow("before handshake")).resolves.toMatchObject({run:1});
    const steered = (words:string) => existsSync(inputLog) && readFileSync(inputLog,"utf8").split("\n").filter(Boolean).some(line => {
      const item = JSON.parse(line); return item.kind === "steer" && item.text === words;
    });
    await until(()=>steered("before handshake"));
    await expect(follow("during the turn")).resolves.toMatchObject({run:1});
    await until(()=>steered("during the turn"));
    expect(reports).toHaveLength(0);
    writeFileSync(join(dir,"finish"),"");
    await until(()=>reports.find(report=>report.run===1));
    expect(reports[0]!.text).toContain("before handshake | during the turn");
    expect(reports[0]).toMatchObject({id:task.task_id,text:expect.stringContaining("one")});
    expect(host.beginReport(task.task_id,1)).toBe(true);
    await host.tool("app_task_checkpoint",{task_id:task.task_id,run:1,outcome:"complete",evidence:"received"});
    await host.close();
    host = make();
    writeSettings(settings, {});
    await host.tool("app_send_message",{task_id:task.task_id,run:1,message:"two"});
    await until(()=>reports.find(report=>report.run===2));
    expect(reports.at(-1)).toMatchObject({id:task.task_id,text:expect.stringContaining("two")});
    const wire = readFileSync(inputLog,"utf8").trim().split("\n").map(line => JSON.parse(line));
    const start = wire.find(line => line.kind.endsWith("-start"));
    expect(JSON.parse(start.text)).toMatchObject({model:"gpt-6.2-sol",sandbox:"workspace-write",approvalPolicy:"on-request",config:{"features.multi_agent":false}});
    expect(JSON.parse(start.text).tools).toContain("app_notify_owner");
    expect(JSON.parse(start.text).tools).not.toContain("app_handoff");
    expect(wire.find(line => line.kind==="resume").thread).toBe(start.thread);
    expect(launches).toEqual([{model:"gpt-6.2-sol",resume:false},{model:"gpt-6.2-sol",resume:true}]);
  } finally { await host.close(); await bot.shutdown({tidy:false}); }
});

it("a Codex coordinator receives a Claude Opus worker's report, then an unavailable ACP launch fails without accepting another task", async () => {
  const dir = tempDir("codex-foreign"), profile = mainProfile(dir);
  mkdirSync(profile.storeDir,{recursive:true});
  const log = join(dir,"claude.jsonl");
  const out: CodexOutput[] = [];
  const bot = new Bot({ profile,deferStartup:true,ledger:new ProcessLedger(join(dir,"ledger.json")),
    prompts:()=>({system:"test",codexWorkerSystem:"worker",headsRule:"",wake:"",tidy:"",handoff:"",resume:""}),
    headConfig:(_p,c)=>({...c,cwd:dir,command:process.execPath,prefixArgs:[join(__dirname,"../fixtures/fake-claude.mjs")],allowedTools:[],env:{FAKE_CLAUDE_LOG:log}}),
    agyConfig:(_p,c)=>{ expect(c).toMatchObject({worker:true,model:"gemini-4-neon-high",effort:null,bypassPermissions:false}); throw Error("ACP unavailable in fixture"); },
    emit(){},log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10 });
  const session = new CodexSession({cwd:dir,instructions:"test",workerInstructions:"worker",model:"gpt-6.2-sol",effort:"xhigh",
    resumeThread:null,workerModel:null,restoredWorkers:[],ownerSession:"owner",workerCore:options => bot.workers.workerCore(options,{}),asyncOutput:items=>out.push(...items)});
  let seq=100;
  const dispatch = async (engine:string, model:string) => {
    const id = ++seq;
    out.push(...session.receive(JSON.stringify({id,method:"item/tool/call",params:{threadId:"coord",turnId:"t1",callId:String(id),tool:"app_handoff",arguments:{name:"check",instructions:"/say route verified",engine,model,...(engine==="claude"?{effort:"max"}:{})}}})));
    const receipt = await until(()=>out.find(item=>item.kind==="write" && item.value.id===id));
    if(receipt.kind!=="write") throw Error("Missing tool receipt");
    return receipt.value.result as {success:boolean;contentItems:{text:string}[]};
  };
  try {
    session.start();
    session.receive(JSON.stringify({id:1,result:{}}));
    session.receive(JSON.stringify({id:2,result:{thread:{id:"coord"}}}));
    const receipt = await dispatch("claude","opus");
    expect(receipt.success).toBe(true);
    const {task_id} = JSON.parse(receipt.contentItems[0]!.text);
    const result = await until(()=>out.find(item=>item.kind==="write" && item.value.method==="turn/start"));
    if(result.kind!=="write") throw Error("Missing report");
    const params = result.value.params as {threadId:string;toolOutput:{output:string}};
    expect(params.threadId).toBe("coord");
    expect(JSON.parse(params.toolOutput.output)).toMatchObject({task_id,engine:"claude",run:1,status:"completed",report:expect.stringContaining("route verified")});
    const args = JSON.parse(readFileSync(log,"utf8").trim()).args as string[];
    expect(args[args.indexOf("--model")+1]).toBe("opus");
    expect(args[args.indexOf("--effort")+1]).toBe("max");
    expect(args).not.toContain("--dangerously-skip-permissions");
    const refused = await dispatch("agy","gemini-4-neon-high");
    expect(refused.success).toBe(false);
    expect(refused.contentItems[0]!.text).toContain("ACP unavailable in fixture");
    expect(session.core.all()).toHaveLength(1);
  } finally { await session.core.close(); await bot.shutdown({tidy:false}); }
});
