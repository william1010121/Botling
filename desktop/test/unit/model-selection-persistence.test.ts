import { expect,it,vi } from 'vitest';
import { mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import {join} from 'node:path';
import {Bot} from '../../src/core/bot';
import {ProcessLedger} from '../../src/core/process/ledger';
import {mainProfile} from '../../src/core/store/workspace';
import {Command,BotSettingsView,MessageView} from '../../src/contract';
import type { AgentHead } from '../../src/core/bot/types';
import { newId, toSwiftDate, type ChatRecord } from '../../src/core/store/records';
import { fake, foreign } from '../helpers/typed-fakes';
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
  // workerDefault (f84861c8a): what app_handoff runs an agy worker with when it names neither; a fresh bot sets none.
  await expect(query({engine:'agy'})).resolves.toEqual({engine:'agy', workerDefault:{model:null,effort:null}, ...result.result});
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

const KIT = "botling-kit.css"; // only GRAPHIC_REPLY_RULE names it
function graphicBot(name: string, engine: string, saved: Record<string, unknown> = {}) {
  const dir = tempDir(name), profile = mainProfile(dir);
  mkdirSync(profile.storeDir, { recursive: true });
  const file = join(profile.storeDir, "bot.json");
  writeFileSync(file, JSON.stringify({ engine, heads: { engines: [engine] }, ...saved }));
  const make = () => new Bot({
    profile, deferStartup: true, ledger: new ProcessLedger(join(dir, "ledger.json")),
    headConfig() { throw Error("No inference authorized"); }, prompts() { throw Error("No inference authorized"); },
    emit() {}, log() {}, approvalTimeoutMs: 100, idleMs: 60000, interruptGraceMs: 10,
  });
  return { profile, file, make };
}
const reply = (text: string): ChatRecord => ({ id: newId(), role: "bot", text, date: toSwiftDate() });
const dividers = (bot: Bot) => bot.records.filter(row => row.role === "divider").map(row => [row.text, row.graphicMode]);

it.each(["claude", "codex", "agy"])("persists graphic mode for one bot and applies it per reply on %s", async engine => {
  const { profile, file, make } = graphicBot("graphic-mode", engine);
  let bot = make();
  try {
    const command = { type: "bot.configure", botId: profile.id, graphicMode: true };
    expect(Command.safeParse({ ...command, graphicMode: "true" }).success).toBe(false);
    expect(Command.safeParse(command).success).toBe(true);
    const prompt = () => bot.compose(bot.newTurn("user", "Compare these", null), false);
    expect(prompt()).not.toContain(KIT);
    bot.configure({ graphicMode: true });
    // The same state again, a reply in between: nothing saved, no second divider.
    bot.add(reply("Between"));
    const save = vi.spyOn(bot.store, "saveSetting");
    bot.configure({ graphicMode: true });
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();
    expect(dividers(bot)).toEqual([["Graphic mode enabled · This bot only", true]]);
    expect(bot.view()).toMatchObject({ graphicMode: true });
    expect(bot.view()).not.toHaveProperty("graphicModeBlocked");
    expect(prompt()).toContain("html_preview");
    expect(bot.compose(bot.newTurn("tidy", "clean up", null), false)).not.toContain(KIT);
    await bot.shutdown({ tidy: false });
    bot = make();
    expect(BotSettingsView.parse(bot.settingsView()).graphicMode).toBe(true);
    const turn = bot.newTurn("user", "Compare these", null);
    const words = bot.compose(turn, false);
    for (const token of ["html_preview", "html_render", KIT, "<choices>"]) expect(words).toContain(token);
    const placed = bot.headRun.place(turn);
    expect(bot.messageView(placed).graphicMode).toBe(true);
    bot.configure({ graphicMode: false });
    expect(JSON.parse(readFileSync(file, "utf8")).graphicMode).toBe(false);
    expect(turn.graphicMode).toBe(true);
    expect(prompt()).not.toContain(KIT);
    // A retry sends the same turn again: its line's mark follows the mode sent this time.
    bot.compose(turn, false);
    expect(placed.graphicMode).toBeUndefined();
    expect(bot.messageView(placed)).not.toHaveProperty("graphicMode");
    expect(bot.turn).toBeNull();
  } finally { await bot.shutdown({ tidy: false }); }
});

it("toggling back with nothing in between leaves no divider, and an ordinary divider is never taken over", async () => {
  const { make } = graphicBot("graphic-dividers", "claude");
  const bot = make();
  try {
    bot.configure({ graphicMode: true });
    bot.configure({ graphicMode: false });
    expect(dividers(bot)).toEqual([]);
    expect(bot.settingsView().graphicMode).toBe(false);
    bot.add({ id: newId(), role: "divider", text: "Restarted → Opus", date: toSwiftDate() });
    bot.configure({ graphicMode: true });
    expect(dividers(bot)).toEqual([["Restarted → Opus", undefined], ["Graphic mode enabled · This bot only", true]]);
    bot.add(reply("A graphic reply"));
    bot.configure({ graphicMode: false });
    bot.configure({ graphicMode: true });
    bot.configure({ graphicMode: false });
    expect(dividers(bot)).toEqual([
      ["Restarted → Opus", undefined], ["Graphic mode enabled · This bot only", true], ["Graphic mode disabled", false],
    ]);
  } finally { await bot.shutdown({ tidy: false }); }
});

it("restores only a stored true as on, and never shows a stored non-boolean mark", async () => {
  const { make } = graphicBot("graphic-stored", "claude", { graphicMode: "false" });
  const bot = make();
  try {
    expect(bot.settingsView().graphicMode).toBe(false);
    expect(bot.view()).toMatchObject({ graphicMode: false });
    expect(bot.compose(bot.newTurn("user", "Compare these", null), false)).not.toContain(KIT);
    const view = bot.messageView(foreign<ChatRecord>({ ...reply("Old"), graphicMode: "yes" }));
    expect(view).not.toHaveProperty("graphicMode");
    expect(MessageView.safeParse(view).success).toBe(true);
  } finally { await bot.shutdown({ tidy: false }); }
});

it("marks a reply whose line is first made when its turn finishes", async () => {
  const { make } = graphicBot("graphic-finish", "claude", { graphicMode: true });
  const bot = make();
  try {
    const turn = bot.newTurn("user", "Compare these", null);
    expect(bot.compose(turn, false)).toContain(KIT);
    turn.reply.add({ kind: "delta", text: "Here is the comparison" });
    expect(turn.record).toBeNull();
    bot.finishTurn(turn, "done");
    expect(turn.record?.graphicMode).toBe(true);
    expect(bot.records.find(row => row.id === turn.messageId)?.graphicMode).toBe(true);
  } finally { await bot.shutdown({ tidy: false }); }
});

it("a steered message moves the reply's mark to the mode it was sent with", async () => {
  const { make } = graphicBot("graphic-steer", "claude", { graphicMode: true });
  const bot = make();
  try {
    const current = bot.newTurn("user", "Compare these", null);
    bot.compose(current, false);
    const record = bot.headRun.place(current);
    expect(record.graphicMode).toBe(true);
    bot.configure({ graphicMode: false });
    const next = bot.newTurn("user", "Just a sentence please", newId());
    expect(bot.compose(next, false)).not.toContain(KIT);
    bot.turns["joinTurn"](current, next);
    expect(current.graphicMode).toBe(false);
    expect(record.graphicMode).toBeUndefined();
  } finally { await bot.shutdown({ tidy: false }); }
});

it.each(["readOnly", "planning", "planningHead", "harmlessHead"] as const)("leaves the rule out while %s and says why", async condition => {
  const { make } = graphicBot(`graphic-${condition}`, "claude", { graphicMode: true });
  const bot = make();
  const head = fake<AgentHead>({ running: true });
  try {
    if (condition === "readOnly") bot.recordsBook.readOnly = true;
    if (condition === "planning") bot.profile.workflow = { startedAt: 1, review: { state: "planning" } };
    if (condition === "planningHead" || condition === "harmlessHead") bot.headRun.attach(head);
    if (condition === "planningHead") bot.headRun["planningHead"] = head;
    if (condition === "harmlessHead") bot.headRun["harmlessHead"] = head;
    const reason = condition === "readOnly" ? "readOnly" : condition === "harmlessHead" ? "unsupported" : "planning";
    expect(bot.headRun.htmlBlocked).toBe(reason);
    expect(bot.compose(bot.newTurn("user", "Compare these", null), false)).not.toContain(KIT);
    if (condition === "readOnly" || condition === "planning") {
      const view = bot.view();
      expect(view.graphicModeBlocked).toBe(reason);
      // Read-only changes nothing, so it offers no switch; otherwise an on mode can still be turned off.
      if (condition === "readOnly") expect(view).not.toHaveProperty("graphicMode");
      else expect(view.graphicMode).toBe(true);
    }
    if (condition === "readOnly") {
      expect(() => bot.configure({ graphicMode: false })).toThrow("Read-only");
      return;
    }
    bot.configure({ graphicMode: false });
    expect(bot.settingsView().graphicMode).toBe(false);
    expect(() => bot.configure({ graphicMode: true })).toThrow(condition === "harmlessHead" ? "no html_render" : "Workflow plan");
    expect(bot.settingsView().graphicMode).toBe(false);
  } finally {
    bot.recordsBook.readOnly = false;
    bot.headRun.detach();
    await bot.shutdown({ tidy: false });
  }
});
