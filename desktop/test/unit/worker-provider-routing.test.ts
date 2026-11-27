import { expect, it } from "vitest";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { Bot } from "../../src/core/bot";
import { AgyWorkers } from "../../src/core/agent/agy-workers";
import { CodexThreads } from "../../src/core/agent/codex";
import { WorkerCore, type WorkerAdapter } from "../../src/core/worker-core";
import { applySetting, launchSettings, readSettings, writeSettings } from "../../src/core/settings";
import { mainProfile } from "../../src/core/store/workspace";
import { ProcessLedger } from "../../src/core/process/ledger";
import { tempDir, until } from "../helpers";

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
  const core = new WorkerCore({ adapters, store: { load: () => [], save() {} }, sink: { item() {} },
    workerRoute: () => launchSettings(readSettings(file)).workerRoutes?.[coordinator],
    port: { ack: "none", deliver: () => "taken" }, ownerSessionId: () => "owner", log() {} });
  const send = async (args: Record<string,unknown>) => {
    const route = core.route({ instructions: "test", ...args });
    return core.handoff(route.kind, route.args);
  };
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
  const settings = join(dir,"settings.json");
  writeSettings(settings, applySetting({}, {key:"workerRoute",value:{coordinator:"agy",route:{engine:"codex",model:"gpt-6.2-sol"}}}));
  const launches: { model: string | null; resume: boolean }[] = [];
  const bot = new Bot({profile,deferStartup:true,ledger:new ProcessLedger(join(dir,"ledger.json")),
    launch: () => launchSettings(readSettings(settings)), headConfig() {throw Error("unexpected Claude launch");},
    codexConfig(_p,c) {
      launches.push({ model:c.codexModel, resume:c.resume });
      return { command:process.execPath, prefixArgs:[join(__dirname,"../fixtures/fake-codex.mjs")],
        cwd:dir,sessionId:c.sessionId,resume:c.resume,threads:new CodexThreads(dir),instructions:c.systemPrompt,workerInstructions:null };
    }, codexWorkerInstructions: () => "Test worker", emit(){},log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10 });
  const reports: {id:string;text:string;run:number}[] = [];
  const make = () => new AgyWorkers({command:"unused",cwd:dir,acpHome:dir,sessionId:"owner",resume:true,model:"agy-head"},
    ()=>{}, (id,text,run)=>reports.push({id,text,run}), ()=>{throw Error("unexpected ACP launch");}, bot.workers.workerCore);
  let host = make();
  try {
    const task = await host.tool("app_handoff",{instructions:"one"});
    await until(()=>reports.find(report=>report.run===1));
    expect(reports[0]).toMatchObject({id:task.task_id,text:expect.stringContaining("one")});
    expect(host.beginReport(task.task_id,1)).toBe(true);
    await host.tool("app_task_checkpoint",{task_id:task.task_id,run:1,outcome:"complete",evidence:"received"});
    await host.close();
    host = make();
    writeSettings(settings, {});
    await host.tool("app_send_message",{task_id:task.task_id,run:1,message:"two"});
    await until(()=>reports.find(report=>report.run===2));
    expect(reports.at(-1)).toMatchObject({id:task.task_id,text:expect.stringContaining("two")});
    expect(launches).toEqual([{model:"gpt-6.2-sol",resume:false},{model:"gpt-6.2-sol",resume:true}]);
  } finally { await host.close(); await bot.shutdown({tidy:false}); }
});
