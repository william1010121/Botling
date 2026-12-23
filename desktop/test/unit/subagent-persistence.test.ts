// Parsed-item and acceptance boundaries, real index/step files, no provider processes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import type { Event } from "../../src/contract";
import type { ChatRecord } from "../../src/core/store/records";
import type { WorkerLedgerRecord } from "../../src/core/worker-core/ledger";
import { botInternals, foreign } from "../helpers/typed-fakes";
import { Bot } from "../../src/core/bot";
import { drainBots } from "../../src/core/hot-swap";
import type { HeadItem } from "../../src/core/agent/codex";
import { BotStore } from "../../src/core/store/bot-store";
import { readSubagentRows } from "../subagent-disk";
import { mainProfile } from "../../src/core/store/workspace";
import { ProcessLedger } from "../../src/core/process/ledger";

const roots: string[] = [], bots: Bot[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  vi.restoreAllMocks();
  for (const bot of bots.splice(0)) await bot.shutdown({ tidy:false });
  vi.clearAllTimers(); vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true});
});
function fixture(primary?: Bot) {
  const root=tempDir('subagent-journal'); roots.push(root);
  const profile=mainProfile(root), events: Event[]=[], log=vi.fn();
  const bot=new Bot({profile,primary,engine:primary?'codex':'claude',deferStartup:true,
    headConfig(){throw Error('No CLI in persistence tests');},prompts(){throw Error('No turn');},
    ledger:new ProcessLedger(join(root,'ledger.json')),emit:event=>events.push(event),log,
    approvalTimeoutMs:100,idleMs:100,interruptGraceMs:100});
  bots.push(bot);
  const folder=primary?join(primary.profile.storeDir,'partner-codex'):profile.storeDir;
  const file=join(folder,'subagents.json');
  const send=(item:HeadItem)=>bot.onSubagentItem(item);
  // A plain subagent: its end notice ends it (an app-managed worker's row is its ledger's projection, tested below).
  const start=(id='worker',type='general-purpose')=>send({kind:'subagentStarted',id,description:'Worker',type,prompt:'Work',background:false});
  const text=(value:string,id='worker')=>send({kind:'subagentText',parent:id,text:value});
  return {bot,folder,file,steps:join(folder,'subagents'),disk:()=>readSubagentRows(file),send,start,text,events,log};
}
it('coalesces running progress at 500ms while critical state is durable before return',async()=>{
  const f=fixture(); f.start();
  expect(f.disk()[0].status).toBe('running');
  for(let i=0;i<20;i++){f.text(`delta-${i}`);await vi.advanceTimersByTimeAsync(20);}
  expect(f.disk()[0].steps).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.disk()).toEqual(f.bot.subagents.list);
  await f.bot.flushForSwap();
  expect(readSubagentRows(f.file)).toEqual(f.bot.subagents.list);
});
it.each(['completed','failed','stopped'])('publishes %s only after its pending progress and terminal status commit',async status=>{
  const f=fixture();f.start();f.text('final evidence');
  f.send({kind:'subagentEnded',id:'worker',status,summary:'final report'});
  expect(f.disk()[0]).toMatchObject({status,result:'final report',steps:[{title:'final evidence'}]});
  expect(f.events.findLast((e): e is Extract<Event,{type:'subagent.updated'}>=>e.type==='subagent.updated')!.subagent.status).toBe(status);
  await f.bot.shutdown({tidy:false});
  expect(readSubagentRows(f.file)).toEqual(f.bot.subagents.list);
});
it('persists execution identity/tool completion and late ended-worker metadata',async()=>{
  const f=fixture();f.start();
  f.send({kind:'subagentExecution',id:'worker',execution:{run:1,threadId:'t',turnId:'u',ownerSessionId:'s'}});
  f.send({kind:'toolUse',id:'read',tool:'Read',title:'Read',detail:'file',parent:'worker',input:{}});
  f.send({kind:'toolResult',id:'read',output:'done',failed:false,parent:'worker'} as HeadItem);
  expect(f.disk()[0]).toMatchObject({execution:{threadId:'t'},steps:[{id:'read',done:true}]});
  f.send({kind:'subagentEnded',id:'worker',status:'completed',summary:'report'});
  f.text('late evidence');f.send({kind:'subagentOutput',id:'worker',counter:'run',tokens:456});
  expect(f.disk()).toEqual(f.bot.subagents.list);
});
it('failed step append throws before publishing; retry includes terminal state and another worker progress',async()=>{
  const f=fixture(); f.start();f.start('other');await f.bot.flushForSwap();
  f.text('pending evidence');
  rmSync(f.steps,{recursive:true,force:true});writeFileSync(f.steps,'blocked');
  const events=f.events.length;
  expect(()=>f.send({kind:'subagentEnded',id:'worker',status:'completed',summary:'final'})).toThrow();
  expect(f.events.slice(events).some(e=>e.type==='subagent.updated')).toBe(false);
  expect(readSubagentRows(f.file).find((r)=>r.id==='worker')!.status).toBe('running');
  rmSync(f.steps);
  f.text('concurrent progress','other');await vi.advanceTimersByTimeAsync(1000);
  expect(f.disk()).toEqual(f.bot.subagents.list);
});
it('shutdown flushes appended steps and both heads',async()=>{
  const f=fixture(),p=fixture(f.bot);f.bot.partners.set(p.bot.engine,p.bot);
  f.start();p.start();f.text('primary');p.text('partner');
  await f.bot.shutdown({tidy:false});
  for(const current of [f,p]){
    expect(readSubagentRows(current.file)).toEqual(current.bot.subagents.list);
  }
});
it('a failed index write rejects shutdown but preserves chat; explicit retry succeeds',async()=>{
  const f=fixture(),p=fixture(f.bot);f.bot.partners.set(p.bot.engine,p.bot);
  f.start();p.start();await f.bot.flushForSwap();f.text('primary');p.text('partner');
  const savedCheckpoint=readFileSync(f.file);
  rmSync(f.file);mkdirSync(f.file);
  await expect(f.bot.shutdown({tidy:false})).rejects.toThrow();
  expect(existsSync(join(f.folder,'chat.json'))).toBe(true);
  rmSync(f.file,{recursive:true});writeFileSync(f.file,savedCheckpoint);
  await f.bot.shutdown({tidy:false});expect(readSubagentRows(f.file)).toEqual(f.bot.subagents.list);
});
it('core handover waits for both heads and refuses success on persistence failure',async()=>{
  const f=fixture(),p=fixture(f.bot);f.bot.partners.set(p.bot.engine,p.bot);f.start();p.start();await f.bot.flushForSwap();
  f.text('pending');p.text('partner');rmSync(f.steps,{recursive:true,force:true});writeFileSync(f.steps,'blocked');
  await expect(drainBots([f.bot],{timeoutMs:0,boundaryMs:0})).rejects.toThrow();
  expect(readSubagentRows(p.file)).toEqual(p.bot.subagents.list);
  rmSync(f.steps);await f.bot.flushForSwap();expect(f.disk()).toEqual(f.bot.subagents.list);
});
it('message acceptance keeps durable chat and worker state',async()=>{
  const f=fixture();f.start();f.bot.holdForSwap(true);
  const accepted=f.bot.send('queued synthetic message');
  expect(accepted.messageId).toBeTruthy();
  expect((JSON.parse(readFileSync(join(f.folder,'chat.json'),'utf8')) as ChatRecord[]).some((r)=>r.role==='user'&&r.text==='queued synthetic message')).toBe(true);
  expect(f.disk()[0].status).toBe('running');
  await f.bot.flushForSwap();expect(readSubagentRows(f.file)).toEqual(f.bot.subagents.list);
});
it('chat write failures are not accepted and shutdown still rejects',async()=>{
  const f=fixture();f.bot.holdForSwap(true);
  const file=join(f.folder,'chat.json');if(existsSync(file))rmSync(file);mkdirSync(file,{recursive:true});
  expect(()=>f.bot.send('must not acknowledge')).toThrow();
  await expect(f.bot.shutdown({tidy:false})).rejects.toThrow();
  rmSync(file,{recursive:true});
});

it('commits both parent step and child status/identity for nested Agent results',async()=>{
  const f=fixture();f.start('parent');
  f.send({kind:'toolUse',id:'child',tool:'Agent',title:'Delegate',detail:'work',parent:'parent',input:{prompt:'Nested task'}});
  expect(f.disk().find(row=>row.id==='child').status).toBe('running');
  f.send({kind:'toolResult',id:'child',output:'Nested report',failed:false,parent:'parent',launch:{agentId:'nested-agent',background:false}} as HeadItem);
  const disk=f.disk();
  expect(disk.find(row=>row.id==='child')).toMatchObject({status:'completed',result:'Nested report',agentID:'nested-agent'});
  expect(disk.find(row=>row.id==='parent').steps[0]).toMatchObject({done:true,output:'Nested report'});
  await f.bot.flushForSwap();expect(readSubagentRows(f.file)).toEqual(f.bot.subagents.list);
});

it('shutdown appends progress still waiting for its 500ms timer to the subagent file',async()=>{
  const f=fixture();f.start();f.text('last words before quit');
  expect(existsSync(join(f.steps,'worker.jsonl'))).toBe(false); // coalesced, not yet appended
  await f.bot.shutdown({tidy:false});
  expect(readFileSync(join(f.steps,'worker.jsonl'),'utf8')).toContain('last words before quit');
});
it('a restarted bot loads the index without steps; opening one subagent reads just its file, skipping bad lines',async()=>{
  const f=fixture();f.start();f.start('other');
  f.text('first');f.text('second');f.text('other words','other');
  f.send({kind:'subagentEnded',id:'worker',status:'completed',summary:'done'});
  await f.bot.shutdown({tidy:false});bots.length=0;
  const worker=join(f.steps,'worker.jsonl');
  writeFileSync(worker,readFileSync(worker,'utf8')+'{corrupt\n');
  rmSync(join(f.steps,'other.jsonl')); // a missing file is an empty history
  const profile=mainProfile(roots[0]!),events:Event[]=[];
  const bot=new Bot({profile,engine:'claude',deferStartup:true,headConfig(){throw Error('No CLI');},prompts(){throw Error('No turn');},
    ledger:new ProcessLedger(join(roots[0]!,'ledger2.json')),emit:e=>events.push(e),log:vi.fn(),approvalTimeoutMs:100,idleMs:100,interruptGraceMs:100});
  bots.push(bot);
  expect(bot.subagents.list.map(s=>s.id)).toEqual(['worker','other']);
  expect(bot.subagents.list.every(s=>s.steps.length===0)).toBe(true);
  expect(bot.subagents.list[0]).toMatchObject({stepCount:2,status:'completed',result:'done'});
  const view=bot.subagentView('worker').subagent;
  expect(view.steps.map(s=>s.title)).toEqual(['first','second']);
  expect(bot.subagentView('other').subagent.steps).toEqual([]);
});

it('an app-managed worker ends by its ledger projection, durable before it is published; its end notice changes nothing',async()=>{
  const f=fixture();f.start('worker','codex-worker');f.text('final evidence');
  f.send({kind:'subagentEnded',id:'worker',status:'completed',summary:'from the engine'});
  expect(f.disk()[0]).toMatchObject({status:'running'});
  botInternals(f.bot).projectWorker(foreign<WorkerLedgerRecord>({v:3,id:'worker',engine:'codex',adapter:'codex-thread',name:'Worker',instructions:'Work',type:null,ownerSessionId:'s',run:1,status:'done',
    report:{state:'pending',text:'final report',status:'done',attempts:0},conversationId:null,processes:[],createdAt:0,runStartedAt:0,endedAt:Date.now(),engineData:{}}));
  expect(f.disk()[0]).toMatchObject({status:'completed',result:'final report',steps:[{title:'final evidence'}]});
  expect(f.events.findLast((e): e is Extract<Event,{type:'subagent.updated'}>=>e.type==='subagent.updated')!.subagent.status).toBe('completed');
});
it('#4 a run that ended before its opening items arrived (Codex buffers them) shows its ledger end, not running',async()=>{
  const f=fixture();
  const view=(status:string,run=1)=>({v:3,id:'w4',engine:'claude',adapter:'component-editor',name:'Editor',instructions:'Edit',type:'ccb-core:component-editor',ownerSessionId:'s',run,status,
    report:{state:status==='running'?'none':'pending',text:status==='running'?null:'The worker could not start: no definition',status:status==='running'?null:'failed',attempts:0},conversationId:null,processes:[],createdAt:0,runStartedAt:0,endedAt:status==='running'?null:Date.now(),engineData:{}});
  botInternals(f.bot).projectWorker(foreign<WorkerLedgerRecord>(view('running')));
  botInternals(f.bot).projectWorker(foreign<WorkerLedgerRecord>(view('failed')));
  f.bot.onWorkerOutput({kind:'subagentStarted',id:'w4',description:'Editor',type:'ccb-core:component-editor',prompt:'Edit',background:true,execution:{run:1,ownerSessionId:null,threadId:null,turnId:null}});
  expect(f.bot.subagents.get('w4')).toMatchObject({status:'failed',result:'The worker could not start: no definition'});
  expect(f.disk()[0]).toMatchObject({status:'failed'});
});

it('caches immutable earlier runs per run count and skips duplicate message.updated when step-visible fields do not change',async()=>{
  const f=fixture();
  const record: ChatRecord = { id: 'msg-1', role: 'bot', text: 'launching', date: 1, steps: [{ id: 'worker', kind: 'subagent', title: 'Worker', done: false, failed: false }] };
  f.bot.records.push(record);
  f.start('worker');
  f.text('run 1 work');
  f.send({kind:'subagentEnded',id:'worker',status:'completed',summary:'run 1 done'});
  // Start run 2 (runs becomes 1); earlier runs are read once and cached while run 2 streams.
  const readSpy = vi.spyOn(f.bot.store, 'readSubagentSteps');
  f.start('worker');
  const beforeMsgs = f.events.filter(e=>e.type==='message.updated').length;
  f.text('run 2 delta 1');
  f.text('run 2 delta 2');
  f.send({kind:'subagentOutput',id:'worker',counter:'run',tokens:100});
  f.send({kind:'subagentOutput',id:'worker',counter:'run',tokens:200});
  expect(readSpy).toHaveBeenCalledTimes(1);
  // Step-visible fields (description/status/toolCount) did not change during text/token deltas, so no redundant message.updated.
  expect(f.events.filter(e=>e.type==='message.updated').length).toBe(beforeMsgs);
  // A tool use increments toolCount and emits message.updated; ending changes status and emits message.updated.
  f.send({kind:'toolUse',id:'t1',tool:'Read',title:'Read',detail:'a.ts',parent:'worker',input:{}});
  expect(f.events.filter(e=>e.type==='message.updated').length).toBe(beforeMsgs + 1);
  f.send({kind:'subagentEnded',id:'worker',status:'completed',summary:'run 2 done'});
  expect(f.events.filter(e=>e.type==='message.updated').length).toBe(beforeMsgs + 2);
  // Starting run 3 increments runs to 2 and refreshes the cached earlier runs.
  f.start('worker');
  expect(readSpy).toHaveBeenCalledTimes(2);
});
