import { expect,it,vi } from 'vitest';
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import {join} from 'node:path';
import {Bot} from '../../src/core/bot';
import {ProcessLedger} from '../../src/core/process/ledger';
import {mainProfile} from '../../src/core/store/workspace';
import {Command,BotSettingsView} from '../../src/contract';
import {tempDir} from '../helpers';
it('persists discovered Claude/subagent IDs and defaults without changing engine routing',async()=>{
 const dir=tempDir('model-persistence'),profile=mainProfile(dir);mkdirSync(profile.storeDir,{recursive:true});
 const file=join(profile.storeDir,'bot.json');
 writeFileSync(file,JSON.stringify({engine:'claude',heads:{engines:['claude','codex','agy'],answerWith:'agy'},model:'old-custom',subagentModel:'old-subagent',agyModel:'old-agy'}));
 const make=()=>new Bot({profile,deferStartup:true,ledger:new ProcessLedger(join(dir,'ledger.json')),headConfig(){throw Error('No inference authorized');},prompts:()=>({system:''}) as any,emit(){},log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10});
 let bot=make();
 try {
  expect(BotSettingsView.parse(bot.settingsView())).toMatchObject({model:'old-custom',subagentModel:'old-subagent'});
  const before=JSON.parse(readFileSync(file,'utf8')).heads;
  expect(Command.safeParse({type:'bot.configure',botId:profile.id,model:'new-provider-model',subagentModel:'new-subagent-model'}).success).toBe(true);
  bot.configure({model:'new-provider-model',subagentModel:'new-subagent-model',codexModel:'new-codex',agyModel:'new-agy'});
  expect(JSON.parse(readFileSync(file,'utf8')).heads).toMatchObject({engines:before.engines,answerWith:before.answerWith});
  await bot.shutdown({tidy:false});bot=make();
  expect(bot.settingsView()).toMatchObject({model:'new-provider-model',subagentModel:'new-subagent-model',codexModel:'new-codex',agyModel:'new-agy'});
  bot.configure({model:null,subagentModel:null,codexModel:null,agyModel:null});
  expect(bot.settingsView()).toMatchObject({model:null,subagentModel:null,codexModel:null,agyModel:null});
  expect(Command.safeParse({type:'bot.configure',botId:profile.id,model:'bad\nmodel'}).success).toBe(false);
  // The Claude subagents' effort: its own key in bot.json, checked against Claude's levels.
  expect(Command.safeParse({type:'bot.configure',botId:profile.id,subagentEffort:'xhigh'}).success).toBe(true);
  expect(Command.safeParse({type:'bot.configure',botId:profile.id,subagentEffort:'turbo'}).success).toBe(false);
  expect(bot.configure({subagentEffort:'xhigh'})).toMatchObject({subagentEffort:'xhigh'});
  expect(JSON.parse(readFileSync(file,'utf8')).subagentEffort).toBe('xhigh');
  expect(()=>bot.configure({subagentEffort:'turbo'})).toThrow('Claude has no turbo effort');
  expect(bot.configure({subagentEffort:null})).toMatchObject({subagentEffort:null});
  expect(JSON.parse(readFileSync(file,'utf8')).subagentEffort).toBeUndefined();
 } finally {await bot.shutdown({tidy:false});}
});

it('validates and routes discovery IPC without changing bot settings',async()=>{
 const {Core}=await import('../../src/core/server');
 const {RENDERER_COMMANDS}=await import('../../src/contract');
 const {until}=await import('../helpers');
 const dir=tempDir('model-ipc'),messages:any[]=[],queries:any[]=[];
 let status:'ready'|'signed-out'='ready';
 let empty=false;
 const core=new Core({dataDir:dir,deferStartup:true,quitTidyMs:0,routineTickMs:0,watchMs:0,componentScanMs:0,waitingScanMs:0,
  headConfig(){throw Error('No inference authorized');},emit:m=>messages.push(m),
  engineModels:async(engine,profile)=>{queries.push({engine,id:profile.id});return {status,source:'fixture runtime',models:empty ? [] : [{id:'runtime-model',name:'Runtime model',isDefault:true,efforts:null}],message:'Catalog'};},
 });
 const call=async(cmd:any,id:string)=>{core.receive({v:10,id,cmd});return await until(()=>messages.find(m=>m.id===id));};
 try {
  const botId=mainProfile(dir).id;
  expect(RENDERER_COMMANDS.has('engine.models')).toBe(true);
  expect((await call({type:'engine.models',botId,engine:'agy'},'staging')).error.code).toBe('conflict');
  await call({type:'boot.commit'},'commit');
  const before=await call({type:'bot.settings',botId},'before');
  const result=await call({type:'engine.models',botId,engine:'agy'},'models');
  expect(result, JSON.stringify(result)).toMatchObject({ok:true,result:{status:'ready',models:[{id:'runtime-model'}]}});
  const bot=core.bots.get(botId)!;
  const query=(args:Record<string,unknown>)=>bot.botTool('app_list_models',args,'coordinator');
  await expect(query({engine:'agy'})).resolves.toEqual({engine:'agy', ...result.result});
  await expect(bot.botTool('app_list_models',{engine:'agy'},'worker')).rejects.toThrow('coordinator');
  for(const args of [{}, {engine:'constructor'}, {engine:'__proto__'}, {engine:'agy',command:'anything'}]) {
    await expect(query(args)).rejects.toThrow('Supply only engine');
  }
  bot.turn={plugin:'example'} as NonNullable<Bot['turn']>;
  try { await expect(query({engine:'agy'})).rejects.toThrow('plugin'); } finally {bot.turn=null;}
  expect(queries).toEqual([{engine:'agy',id:botId},{engine:'agy',id:botId}]);
  empty=true;
  await expect(query({engine:'claude'})).resolves.toMatchObject({status:'ready',models:[]});
  const engineModels=bot.options.engineModels!;
  const pending=vi.spyOn(bot.options,'engineModels').mockImplementationOnce(async (...args)=>{
    const value=await engineModels(...args);
    bot.turn={plugin:'example'} as NonNullable<Bot['turn']>;
    return value;
  });
  try {await expect(query({engine:'agy'})).rejects.toThrow('turn changed');} finally {bot.turn=null; pending.mockRestore();}
  status='signed-out';
  await expect(query({engine:'codex'})).rejects.toThrow('signed-out');
  expect(queries.slice(-3)).toEqual([{engine:'claude',id:botId},{engine:'agy',id:botId},{engine:'codex',id:botId}]);
  expect((await call({type:'bot.settings',botId},'after')).result).toEqual(before.result);
  expect((await call({type:'engine.models',botId,engine:'invented'},'bad')).ok).toBe(false);
 }finally{await core.shutdown();}
});

it('keeps a bot\'s own Antigravity workers\' model and effort and Codex workers\' choice in bot.json',async()=>{
 const dir=tempDir('agy-worker-persistence'),profile=mainProfile(dir);mkdirSync(profile.storeDir,{recursive:true});
 const file=join(profile.storeDir,'bot.json');
 writeFileSync(file,JSON.stringify({engine:'agy',heads:{engines:['agy','codex']}}));
 const make=()=>new Bot({profile,deferStartup:true,ledger:new ProcessLedger(join(dir,'ledger.json')),headConfig(){throw Error('No inference authorized');},prompts:()=>({system:''}) as any,emit(){},log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10});
 let bot=make();
 try {
  expect(bot.settingsView()).toMatchObject({agyWorkerModel:null,agyWorkerEffort:null,codexWorkers:null});
  expect(Command.safeParse({type:'bot.configure',botId:profile.id,agyWorkerModel:'gemini-flash',agyWorkerEffort:'low',codexWorkers:{model:'gpt-6-sol',effort:null,fast:true}}).success).toBe(true);
  bot.configure({agyWorkerModel:'gemini-flash',agyWorkerEffort:'low',codexWorkers:{model:'gpt-6-sol',effort:null,fast:true}});
  expect(JSON.parse(readFileSync(file,'utf8'))).toMatchObject({agyWorkerModel:'gemini-flash',agyWorkerEffort:'low',codexWorkers:{model:'gpt-6-sol',fast:true}});
  await bot.shutdown({tidy:false});bot=make();
  expect(bot.settingsView()).toMatchObject({agyWorkerModel:'gemini-flash',agyWorkerEffort:'low',codexWorkers:{model:'gpt-6-sol',effort:null,fast:true}});
  expect(()=>bot.configure({agyWorkerEffort:'max'})).toThrow('Antigravity has no max effort');
  // The app's default reaching every bot (Settings → Models & workers) writes the same keys.
  bot.applyEngineDefaults({agyWorkerEffort:'high'});
  expect(bot.settingsView()).toMatchObject({agyWorkerEffort:'high'});
  bot.configure({agyWorkerModel:null,agyWorkerEffort:null,codexWorkers:null});
  expect(bot.settingsView()).toMatchObject({agyWorkerModel:null,agyWorkerEffort:null,codexWorkers:null});
  const saved=JSON.parse(readFileSync(file,'utf8'));
  expect('agyWorkerModel' in saved||'agyWorkerEffort' in saved||'codexWorkers' in saved).toBe(false);
 } finally {await bot.shutdown({tidy:false});}
});

it.each(["claude", "codex", "agy"])("persists graphic mode for one bot and applies it per reply on %s", async engine => {
  const dir = tempDir("graphic-mode"), profile = mainProfile(dir);
  mkdirSync(profile.storeDir, { recursive: true });
  writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine, heads: { engines: [engine] } }));
  const make = () => new Bot({
    profile, deferStartup: true, ledger: new ProcessLedger(join(dir, "ledger.json")),
    headConfig() { throw Error("No inference authorized"); }, prompts() { throw Error("No inference authorized"); },
    emit() {}, log() {}, approvalTimeoutMs: 100, idleMs: 60000, interruptGraceMs: 10,
  });
  let bot = make();
  try {
    const command = { type: "bot.configure", botId: profile.id, graphicMode: true };
    expect(Command.safeParse({ ...command, graphicMode: "true" }).success).toBe(false);
    expect(Command.safeParse(command).success).toBe(true);
    const prompt = () => bot.compose(bot.newTurn("user", "Compare these", null), false);
    expect(prompt()).not.toContain("html_render");
    bot.configure({ graphicMode: true });
    bot.configure({ graphicMode: true });
    expect(bot.records.filter(row => row.role === "divider")).toHaveLength(1);
    expect(bot.view().graphicMode).toBe(true);
    const blocked = vi.spyOn(bot.headRun, "canRenderHtml", "get").mockReturnValue(false);
    expect(bot.view().graphicMode).toBeUndefined();
    expect(prompt()).not.toContain("html_render");
    expect(() => bot.configure({ graphicMode: false })).toThrow("html_render");
    blocked.mockRestore();
    expect(prompt()).toContain("html_preview");
    expect(bot.compose(bot.newTurn("tidy", "clean up", null), false)).not.toContain("html_render");
    await bot.shutdown({ tidy: false });
    bot = make();
    expect(BotSettingsView.parse(bot.settingsView()).graphicMode).toBe(true);
    const turn = bot.newTurn("user", "Compare these", null);
    const words = bot.compose(turn, false);
    for (const token of ["html_preview", "html_render", "botling-kit.css", "<choices>"]) expect(words).toContain(token);
    bot.configure({ graphicMode: false });
    expect(turn.graphicMode).toBe(true);
    expect(prompt()).not.toContain("html_render");
    expect(bot.records.map(row => [row.role, row.graphicMode])).toEqual([["divider", false]]);
    expect(bot.messageView(bot.headRun.place(turn)).graphicMode).toBe(true);
    bot.configure({ graphicMode: true });
    expect(bot.records.map(row => row.role)).toEqual(["divider", "bot", "divider"]);
    expect(bot.turn).toBeNull();
  } finally { await bot.shutdown({ tidy: false }); }
});
