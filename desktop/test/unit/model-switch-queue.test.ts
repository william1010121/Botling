// A model or effort change waits only for the work of the head it changes, and a message sent while
// that head's own work runs is queued (with a card) and sent on the new settings once the work ends.
import {afterEach,expect,it,vi} from 'vitest';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const fixture=vi.hoisted(()=>{
 const heads:any[]=[];
 class Head {
  running=false;pid=0;exited=Promise.resolve();completionDependencies:any[]=[];sent:string[]=[];stops=0;
  constructor(readonly config:any,readonly handlers:any){heads.push(this);}
  start(){this.running=true;queueMicrotask(()=>this.handlers.onItem({kind:'init',sessionId:this.config.sessionId}));}
  send(text:string){this.sent.push(text);}
  steer(text:string){this.sent.push(text);return true;}
  endTurn(){this.handlers.onItem({kind:'result',ok:true,text:'Finished',subtype:'end_turn'});}
  finish(){this.stops++;this.running=false;this.handlers.onExit({code:0,signal:null,stderr:'',expected:true,silent:false});}
  async terminate(){this.finish();return {killed:[],forced:false};}
 }
 return {heads,Head};
});
vi.mock('../../src/core/agent/head',async original=>{ const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {...await original<any>(),ClaudeHead:class extends fixture.Head{ readonly engine = 'claude' as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); } }}; });
vi.mock('../../src/core/agent/codex',async original=>{ const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {...await original<any>(),CodexHead:class extends fixture.Head{ readonly engine = 'codex' as const; readonly capabilities = HEAD_CAPABILITIES.codex; }}; });
vi.mock('../../src/core/agent/agy-acp-verify', () => ({ verifyAcpRuntime() {} }));
vi.mock('../../src/core/agent/agy-acp-head',async () => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {AgyAcpHead:class extends fixture.Head{ readonly engine = 'agy' as const; readonly capabilities = HEAD_CAPABILITIES.agy; }}; });
import {AgyWorkers} from '../../src/core/agent/agy-workers';
import {Bot} from '../../src/core/bot';
import {mainProfile} from '../../src/core/store/workspace';
import {botPrompts} from '../../src/core/prompts';
import {CodexThreads} from '../../src/core/agent/codex';
import {toSwiftDate} from '../../src/core/store/records';
import type {ChatRecord} from '../../src/core/store/records';
import type {BackgroundTask} from '../../src/core/background-tasks';
import type {ProcessLedger} from '../../src/core/process/ledger';
import {tempDir,until} from '../helpers';
import {fake} from '../helpers/typed-fakes';
const bots:Bot[]=[];
afterEach(async()=>{for(const b of bots.splice(0))await b.shutdown({tidy:false});fixture.heads.length=0;});
function make(engine:'claude'|'codex'|'agy',engines:string[]=[engine]){
 const folder=tempDir('model-switch-queue'),profile=mainProfile(folder);mkdirSync(profile.storeDir,{recursive:true});
 writeFileSync(join(profile.storeDir,'bot.json'),JSON.stringify({engine,model:'old',agyModel:'old',heads:{engines,answerWith:engine,codexModel:'old'}}));
 const b=new Bot({profile,deferStartup:true,ledger:fake<ProcessLedger>({record(){},forget(){}}),
 headConfig(_p,c){return {...c,command:'/never-spawn',cwd:folder,allowedTools:[]};},
 agyConfig(_p,c){return {...c,transport:'acp',command:'/never-spawn'};},
 codexConfig(_p,c){return {command:'/never-spawn',cwd:folder,threads:new CodexThreads(join(folder,'threads')),sessionId:c.sessionId,resume:c.resume,model:c.codexModel,effort:c.effort,instructions:c.systemPrompt,workerInstructions:null};},
 prompts:(engine,heads)=>botPrompts({profile,engine,heads}),emit(){},log(){},idleMs:600000,approvalTimeoutMs:1000,interruptGraceMs:10});bots.push(b);return b;
}
const settle=()=>new Promise(r=>setImmediate(r));
/** A reply of `engine` in the chat with a background task still running (e.g. an Antigravity worker). */
function runningTask(b:Bot,engine:string,id:string){
 b.records.push({id:`reply-${id}`,role:'bot',text:'',date:toSwiftDate(),state:'done',engine,backgroundTasks:[{id,kind:'agent',title:'worker',status:'running',startedAt:toSwiftDate()}]});
}
/** A worker of `type` the head started in the background: its running row and the chip in its reply (the chip's id is the row's). */
function runningWorker(b:Bot,id:string,type:string){
 b.subagents.toolUse({id,tool:'Agent',title:'worker',detail:'work',parent:null,input:{description:'worker',prompt:'work',subagent_type:type,run_in_background:true}});
 runningTask(b,'claude',id);
}
const texts=(b:Bot)=>b.snapshot().messages.map((m:any)=>m.text);
const tasksOf=(r:ChatRecord):BackgroundTask[]=>Array.isArray(r.backgroundTasks)?r.backgroundTasks:[];
const chip=(b:Bot,id:string)=>b.records.flatMap(tasksOf).find(t=>t.id===id);
async function idleFirstTurn(b:Bot){
 b.send('first');await until(()=>fixture.heads[0]?.sent.length);
 const first=fixture.heads[0];first.endTurn();await settle();return first;
}

it('a partner head\'s background task in the shared chat does not hold back a Claude model change',async()=>{
 const b=make('claude',['claude','agy']);
 const first=await idleFirstTurn(b);
 runningTask(b,'agy','agy-worker-1');
 b.configure({model:'new-model'});b.send('use the new model');
 await until(()=>fixture.heads[1]?.sent.length);
 expect(first.stops).toBe(1);
 expect(fixture.heads[1].config.model).toBe('new-model');
 expect(fixture.heads[1].sent.at(-1)).toContain('use the new model');
 expect(texts(b).join('\n')).not.toContain('waiting for active work');
 // The partner's task was not marked stopped by Claude's restart.
 expect(tasksOf(b.records.find(r=>r.id==='reply-agy-worker-1')!)[0]!.status).toBe('running');
});

it('its own background task queues the message with a card, then sends it on the new model when the task ends',async()=>{
 const b=make('claude',['claude','agy']);
 const first=await idleFirstTurn(b);
 runningTask(b,'claude','own-task');
 b.configure({model:'new-model'});b.send('use the new model');await settle();
 expect(first.sent).toHaveLength(1);expect(first.stops).toBe(0);
 const card=texts(b).find(t=>t.includes('waiting for active work'));
 expect(card).toContain('queued');
 // Nothing failed: the message is not marked failed and asks for no resend.
 expect(texts(b).join('\n')).not.toContain('Send this message again');
 b.endBackground('own-task','completed',null);
 await until(()=>fixture.heads[1]?.sent.length);
 expect(first.stops).toBe(1);
 expect(fixture.heads[1].config.model).toBe('new-model');
 expect(fixture.heads[1].sent.at(-1)).toContain('use the new model');
 expect(texts(b).join('\n')).not.toContain('waiting for active work');
});

it('messages sent while one is queued go after it, in order',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningTask(b,'claude','own-task');
 b.configure({model:'new-model'});b.send('one');await settle();b.send('two');await settle();
 expect(first.sent).toHaveLength(1);
 b.endBackground('own-task','completed',null);
 await until(()=>fixture.heads[1]?.sent.length);
 expect(fixture.heads[1].sent[0]).toContain('one');expect(fixture.heads[1].sent.join()).not.toContain('two');
 fixture.heads[1].endTurn();await until(()=>fixture.heads[1].sent.length>1);
 expect(fixture.heads[1].sent[1]).toContain('two');
});

it('a host still counts the workers it carries: an Antigravity head with workers queues, then sends when they finish',async()=>{
 const b=make('agy');
 const first=await idleFirstTurn(b);
 first.handlers.onItem({kind:'managedPending',pending:true});
 b.configure({agyModel:'new-model'});b.send('use the new model');await settle();
 expect(first.sent).toHaveLength(1);expect(first.stops).toBe(0);
 expect(texts(b).join('\n')).toContain('waiting for active work');
 first.handlers.onItem({kind:'managedPending',pending:false});
 await until(()=>fixture.heads[1]?.sent.length);
 expect(fixture.heads[1].config.model).toBe('new-model');
 expect(fixture.heads[1].sent.at(-1)).toContain('use the new model');
});

it('taking back the queued message removes its card and restarts nothing',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningTask(b,'claude','own-task');
 b.configure({model:'new-model'});const queued=b.send('never mind');await settle();
 expect(texts(b).join('\n')).toContain('waiting for active work');
 await b.stop(queued.turnId ?? b.queue[0]!.id);
 expect(texts(b).join('\n')).not.toContain('waiting for active work');
 expect(first.stops).toBe(0);expect(first.sent).toHaveLength(1);
});

// A Claude worker is a process of its own (`ownProcessWorker`): the head's restart for a new model leaves it be.
it('a running own-process Claude worker does not hold a model change back: the head restarts at once',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningWorker(b,'own-process-worker','claude-worker');
 b.configure({model:'new-model'});b.send('use the new model');
 await until(()=>fixture.heads[1]?.sent.length);
 expect(first.stops).toBe(1);
 expect(fixture.heads[1].config.model).toBe('new-model');
 expect(fixture.heads[1].sent.at(-1)).toContain('use the new model');
 expect(texts(b).join('\n')).not.toContain('waiting for active work');
 // The worker goes on past the head's restart: its chip stays at work (its end is the ledger's).
 expect(chip(b,'own-process-worker')!.status).toBe('running');
});

it('a head that exits on its own (not for a restart) still marks an own-process worker\'s chip stopped',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningWorker(b,'own-process-worker','claude-worker');
 first.running=false;first.handlers.onExit({code:1,signal:null,stderr:'',expected:false,silent:false});
 expect(chip(b,'own-process-worker')!.status).toBe('stopped');
});

it('a head that exits expected but not for a restart (it went to sleep) still marks an own-process worker\'s chip stopped',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningWorker(b,'own-process-worker','claude-worker');
 first.finish();
 expect(chip(b,'own-process-worker')!.status).toBe('stopped');
});

it('an in-head subagent (not a worker process) still holds a model change back',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningWorker(b,'in-head-subagent','general-purpose');
 b.configure({model:'new-model'});b.send('use the new model');await settle();
 expect(first.sent).toHaveLength(1);expect(first.stops).toBe(0);
 expect(texts(b).find(t=>t.includes('waiting for active work'))).toContain('1 subagent');
});

it('a chip with no worker row (a Monitor or a background command) still holds a model change back, even beside an own-process worker',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningWorker(b,'own-process-worker','claude-worker');
 b.records.push({id:'reply-cmd',role:'bot',text:'',date:toSwiftDate(),state:'done',engine:'claude',backgroundTasks:[{id:'cmd-1',kind:'command',title:'sleep 600',status:'running',startedAt:toSwiftDate()}]});
 b.configure({model:'new-model'});b.send('use the new model');await settle();
 expect(first.sent).toHaveLength(1);expect(first.stops).toBe(0);
 expect(texts(b).find(t=>t.includes('waiting for active work'))).toContain('background tasks');
 // The command ends; the worker goes on, and the held message is sent on the new model.
 b.endBackground('cmd-1','completed',null);
 await until(()=>fixture.heads[1]?.sent.length);
 expect(first.stops).toBe(1);
 expect(fixture.heads[1].config.model).toBe('new-model');
});

it('an in-head subagent beside an own-process worker still holds',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningWorker(b,'own-process-worker','claude-worker');
 runningWorker(b,'in-head-subagent','general-purpose');
 b.configure({model:'new-model'});b.send('use the new model');await settle();
 expect(first.stops).toBe(0);
 const card=texts(b).find(t=>t.includes('waiting for active work'))!;
 expect(card).toContain('1 subagent');
});

it('resumes an Antigravity session with an uncertain old report and accepts a model switch exactly once', async () => {
 const b = make('agy');
 b.send('first turn');
 await until(() => fixture.heads[0]?.sent.length);
 const first = fixture.heads[0];
 const home = tempDir('agy-model-switch');
 const id = '11111111-2222-4333-8444-555555555555';
 const config = {...first.config, acpHome: home, resume: true};
 writeFileSync(join(home, 'workers.json'), JSON.stringify({version: 2, ownerSessionId: config.sessionId, workers: [{
  id, sessionId: id, run: 1, name: 'ended', instructions: 'work', status: 'completed', active: false, cleaning: false,
  reportPending: true, reportDispatching: true, report: 'uncertain delivery',
 }]}));
 const reports = vi.fn();
 const workers = new AgyWorkers(config, first.handlers.onItem, reports, () => { throw Error('unexpected launch'); });
 const {AgyAcpHead} = await vi.importActual<typeof import('../../src/core/agent/agy-acp-head')>('../../src/core/agent/agy-acp-head');
 const acp = new AgyAcpHead(config, first.handlers);
 // Run the real end-of-turn managedPending calculation against the restored worker ledger.
 Object.assign(acp, {workers, protocol: {send: async () => { first.endTurn(); return true; }, close() {}}});
 try {
  acp.send('first turn', 'turn-id');
  await settle();
  b.configure({agyModel: 'new-model'});
  b.send('on the new model');
  await settle();
  expect(texts(b).join('\n')).not.toContain('waiting for active work');
  await until(() => fixture.heads[1]?.sent.length);
  expect(first.stops).toBe(1);
  expect(fixture.heads[1].config.model).toBe('new-model');
  expect(fixture.heads[1].sent).toHaveLength(1);
  expect(fixture.heads[1].sent[0]).toContain('on the new model');
  expect(reports).not.toHaveBeenCalled();
  expect(workers.completionDependencies).toMatchObject([{id, run: 1, state: 'reportQueued'}]);
  expect(workers.beginReport(id, 1)).toBe(false);
 } finally { await acp.terminate(); }
});

it('sends the held message once when the last Antigravity report turn fails', async () => {
 const b = make('agy');
 const first = await idleFirstTurn(b);
 const config = {...first.config, acpHome: tempDir('agy-report-hold')};
 const {AgyAcpHead} = await vi.importActual<typeof import('../../src/core/agent/agy-acp-head')>('../../src/core/agent/agy-acp-head');
 const acp = new AgyAcpHead(config, first.handlers);
 let worker!: Parameters<ConstructorParameters<typeof AgyWorkers>[3]>[1];
 const reports: string[] = [];
 const workers = new AgyWorkers(config, event => b.workers.onWorkerOutput(event), (taskId, text, taskRun) => {
  reports.push(taskId);
  acp['queue'].push({taskId, taskRun, text, uuid: 'report', images: []});
  void acp['drain']();
 }, (_config, handlers) => {
  worker = handlers;
  return {start() {}, send() {}, answer() {}, async terminate() { return {killed: [], forced: false}; }};
 }, b.workers.workerCore);
 let failReport!: () => void;
 const protocol = {send: () => new Promise<boolean>(resolve => { failReport = () => {
  first.handlers.onItem({kind: 'result', ok: false, text: '', error: 'report cancelled', subtype: 'cancelled'});
  resolve(false);
 }; }), close() {}};
 Object.assign(acp, {workers, protocol});
 try {
  const {task_id} = await workers.tool('app_handoff', {instructions: 'work'});
  b.configure({agyModel: 'new-model'});
  b.send('queued for the new model');
  await settle();
  expect(texts(b).join('\n')).toContain('waiting for active work');
  worker.onItem({kind: 'result', ok: true, text: 'finished', error: '', subtype: 'end_turn'});
  await until(() => failReport);
  expect(workers.hostedLive).toEqual([task_id]);
  expect(first.stops).toBe(0);
  expect(first.sent).toHaveLength(1);
  failReport();
  await settle();
  expect(b.managedPending).toBe(false);
  expect(b.restartWorkRunning).toBe(false);
  await until(() => fixture.heads[1]?.sent.length);
  expect(reports).toEqual([task_id]);
  expect(first.stops).toBe(1);
  expect(fixture.heads[1].config.model).toBe('new-model');
  expect(fixture.heads[1].sent).toHaveLength(1);
  expect(fixture.heads[1].sent[0]).toContain('queued for the new model');
  expect(texts(b).join('\n')).not.toContain('waiting for active work');
 } finally { await acp.terminate(); }
});

it('repeated plugin changes deliver once to a busy head and reload on the next idle turn',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningTask(b,'claude','poller');
 b.reloadPlugins();
 b.reloadPlugins();
 b.send('check progress');
 expect(b.queue).toHaveLength(0);
 await until(()=>first.sent.length===2);
 expect(first.sent[1]).toContain('check progress');
 expect(first.stops).toBe(0);
 expect(texts(b).join('\n')).not.toContain('waiting for active work');
 expect(b.restartForPluginsOnly).toBe(true);
 first.endTurn();await until(()=>!b.turn);
 b.endBackground('poller','completed',null);
 b.send('next idle turn');
 await until(()=>fixture.heads[1]?.sent.length);
 expect(first.stops).toBe(1);
 expect(fixture.heads[1].sent).toHaveLength(1);
 expect(fixture.heads[1].sent[0]).toContain('next idle turn');
 expect(texts(b).filter(t=>t==='Restarted → loading new plugins')).toHaveLength(1);
});

it('a plugin reload cannot mask an explicit effort change or duplicate the held user line',async()=>{
 const b=make('claude');
 const first=await idleFirstTurn(b);
 runningWorker(b,'in-head','general-purpose');
 runningTask(b,'claude','poller');
 b.configure({efforts:{claude:'low'}});
 b.reloadPlugins();
 const sent=b.send('use low effort');
 b.reloadPlugins();
 b.checkSettingsHold();
 b.checkSettingsHold();
 expect(b.queue.map(t=>t.id)).toEqual([sent.turnId]);
 expect(b.snapshot().messages.filter(m=>m.queued)).toMatchObject([{text:'use low effort'}]);
 expect(first.sent).toHaveLength(1);
 const notices=texts(b).filter(t=>t.includes('waiting for active work'));
 expect(notices).toHaveLength(1);
 expect(notices[0]).toContain('on Low effort');
});
