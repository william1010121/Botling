// The card a message waits behind while a model/effort restart waits for the head's own work (`BotRestart.holdCard`). Work
// that never ends (a poller) used to hold the message for ever with no way out; the card's two ways out are tested here:
// "Restart now" (the work is stopped, the restart goes ahead, the message follows on the new settings) and "Send on current
// settings" (the message goes now to the running head; the restart still waits). Each queued message is sent exactly once.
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
  /** Its process group is gone once it stopped (a test keeps it alive by replacing this). */
  gone():boolean|undefined{return !this.running;}
 }
 return {heads,Head};
});
vi.mock('../../src/core/agent/head',async original=>{ const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {...await original<typeof import('../../src/core/agent/head')>(),ClaudeHead:class extends fixture.Head{ readonly engine = 'claude' as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); } }}; });
vi.mock('../../src/core/agent/codex',async original=>{ const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {...await original<typeof import('../../src/core/agent/codex')>(),CodexHead:class extends fixture.Head{ readonly engine = 'codex' as const; readonly capabilities = HEAD_CAPABILITIES.codex; }}; });
vi.mock('../../src/core/agent/agy-acp-verify', () => ({ verifyAcpRuntime() {} }));
vi.mock('../../src/core/agent/agy-acp-head',async () => { const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {AgyAcpHead:class extends fixture.Head{ readonly engine = 'agy' as const; readonly capabilities = HEAD_CAPABILITIES.agy; }}; });
import {Bot} from '../../src/core/bot';
import {HOLD_RESTART_NOW,HOLD_SEND_NOW} from '../../src/core/bot/restart';
import {mainProfile} from '../../src/core/store/workspace';
import {botPrompts} from '../../src/core/prompts';
import {CodexThreads} from '../../src/core/agent/codex';
import {toSwiftDate} from '../../src/core/store/records';
import type {ChatRecord} from '../../src/core/store/records';
import type {BackgroundTask} from '../../src/core/background-tasks';
import type {ProcessLedger} from '../../src/core/process/ledger';
import {tempDir,until} from '../helpers';
import {fake} from '../helpers/typed-fakes';
type EngineName='claude'|'codex'|'agy';
const bots:Bot[]=[];
afterEach(async()=>{for(const b of bots.splice(0))await b.shutdown({tidy:false});fixture.heads.length=0;});
function make(engine:EngineName){
 const folder=tempDir('restart-hold-exits'),profile=mainProfile(folder);mkdirSync(profile.storeDir,{recursive:true});
 writeFileSync(join(profile.storeDir,'bot.json'),JSON.stringify({engine,model:'old',agyModel:'old',heads:{engines:[engine],answerWith:engine,codexModel:'old'}}));
 const b=new Bot({profile,deferStartup:true,ledger:fake<ProcessLedger>({record(){},forget(){}}),
 headConfig(_p,c){return {...c,command:'/never-spawn',cwd:folder,allowedTools:[]};},
 agyConfig(_p,c){return {...c,transport:'acp',command:'/never-spawn'};},
 codexConfig(_p,c){return {command:'/never-spawn',cwd:folder,threads:new CodexThreads(join(folder,'threads')),sessionId:c.sessionId,resume:c.resume,model:c.codexModel,effort:c.effort,instructions:c.systemPrompt,workerInstructions:null};},
 prompts:(engine,heads)=>botPrompts({profile,engine,heads}),emit(){},log(){},idleMs:600000,approvalTimeoutMs:1000,interruptGraceMs:10});bots.push(b);return b;
}
const settle=()=>new Promise(r=>setImmediate(r));
const newModel=(b:Bot,engine:EngineName)=>b.configure(engine==='claude'?{model:'new-model'}:engine==='codex'?{codexModel:'new-model'}:{agyModel:'new-model'});
/** A poller the head started in the background that never ends on its own (eeg polls a GPU host every minute). */
function poller(b:Bot,engine:string,id='poller'){
 b.records.push({id:`reply-${id}`,role:'bot',text:'',date:toSwiftDate(),state:'done',engine,backgroundTasks:[{id,kind:'command',title:'poll 4090-2 every minute',status:'running',startedAt:toSwiftDate()}]});
}
const tasksOf=(r:ChatRecord):BackgroundTask[]=>Array.isArray(r.backgroundTasks)?r.backgroundTasks:[];
const chip=(b:Bot,id:string)=>b.records.flatMap(tasksOf).find(t=>t.id===id);
const card=(b:Bot)=>b.records.find(r=>r.role==='notice'&&r.text.includes('waiting for active work'));
const texts=(b:Bot)=>b.snapshot().messages.map((m)=>m.text);
/**
 * The turns any head was sent for the message `words`: a user message is a paragraph of its own in what its turn sends
 * (`BotGroup.send` joins with a blank line). A wake briefing quotes the chat as `[time] User: …` and the reactions note as
 * JSON, neither a paragraph equal to the words, so a quote is not counted as a delivery.
 */
const deliveries=(words:string)=>fixture.heads.flatMap(h=>h.sent as string[]).filter(s=>s.split('\n\n').some(p=>p.trim()===words)).length;
async function idleFirstTurn(b:Bot){
 b.send('first');await until(()=>fixture.heads[0]?.sent.length);
 const first=fixture.heads[0];first.endTurn();await settle();return first;
}
/** A message held behind a model change while the never-ending poller runs. */
async function held(engine:EngineName,words='use the new model'){
 const b=make(engine);
 const first=await idleFirstTurn(b);
 poller(b,engine);
 newModel(b,engine);b.send(words);await settle();
 return {b,first};
}

it('reproduces the wedge: work that never ends holds the message, and the card offers both ways out',async()=>{
 const {b,first}=await held('claude');
 // The poller never ends: however often the hold is checked (its 15 s timer), the message stays queued.
 for(let i=0;i<5;i++){b.checkSettingsHold();await settle();}
 expect(first.sent).toHaveLength(1);expect(first.stops).toBe(0);
 expect(b.queue).toHaveLength(1);
 const notice=card(b)!;
 expect(notice.choices?.map(c=>c.label)).toEqual([HOLD_RESTART_NOW,HOLD_SEND_NOW]);
 expect(notice.appQuestion).toBe(true);
 const view=b.snapshot().messages.find((m)=>m.id===notice.id)!;
 expect(view.choices?.map(c=>c.label)).toEqual([HOLD_RESTART_NOW,HOLD_SEND_NOW]);
 expect(view.chosen??null).toBeNull();expect(view.answer??null).toBeNull();
});

for(const engine of ['claude','codex','agy'] as const){
 it(`${engine}: "Restart now" stops the work, restarts on the new model and sends the queued message once`,async()=>{
  const {b,first}=await held(engine);
  const notice=card(b)!;
  expect(b.choose(notice.id,0)).toEqual({accepted:true});
  await until(()=>fixture.heads[1]?.sent.length);
  expect(first.stops).toBe(1);
  expect(fixture.heads[1].config.model).toBe('new-model');
  const sent=fixture.heads[1].sent[0] as string;
  expect(sent).toContain('use the new model');
  // It is told its work was cut off, and the chat says it restarted.
  expect(sent).toContain('was stopped for this restart');
  expect(texts(b).some(t=>t.startsWith('Restarted'))).toBe(true);
  // The poller went with the old process; the card is gone.
  expect(chip(b,'poller')!.status).toBe('stopped');
  expect(card(b)).toBeUndefined();
  // A second tap on the same card (gone now) does nothing.
  expect(()=>b.choose(notice.id,0)).toThrow('No such question');
  expect(()=>b.choose(notice.id,1)).toThrow('No such question');
  await settle();
  expect(deliveries('use the new model')).toBe(1);
  expect(first.sent).toHaveLength(1);
  expect(fixture.heads).toHaveLength(2);
 });

 it(`${engine}: "Send on current settings" sends now to the running head; the restart still waits`,async()=>{
  const {b,first}=await held(engine,'answer me now');
  const notice=card(b)!;
  expect(b.choose(notice.id,1)).toEqual({accepted:true});
  await until(()=>first.sent.length===2);
  expect(first.sent[1]).toContain('answer me now');
  expect(first.stops).toBe(0);expect(fixture.heads).toHaveLength(1);
  expect(card(b)).toBeUndefined();
  expect(b.modelSettingsPending).toBe(true);expect(b.restartPending).toBe(true);
  expect(chip(b,'poller')!.status).toBe('running');
  first.endTurn();await settle();
  expect(deliveries('answer me now')).toBe(1);
  // The poller ends: the next message restarts first and goes on the new model.
  b.endBackground('poller','completed',null);
  b.send('later');
  await until(()=>fixture.heads[1]?.sent.length);
  expect(first.stops).toBe(1);
  expect(fixture.heads[1].config.model).toBe('new-model');
  expect(fixture.heads[1].sent[0]).toContain('later');
  expect(deliveries('answer me now')).toBe(1);
 });
}

it('"Restart now" sends every queued message, in order, each once',async()=>{
 const {b,first}=await held('claude','first queued line');
 b.send('second queued line');await settle();
 expect(b.queue).toHaveLength(2);
 expect(b.records.filter(r=>r.role==='notice'&&r.text.includes('waiting for active work'))).toHaveLength(1);
 b.choose(card(b)!.id,0);
 await until(()=>fixture.heads[1]?.sent.length);
 expect(fixture.heads[1].sent[0]).toContain('first queued line');expect(fixture.heads[1].sent.join()).not.toContain('second queued line');
 fixture.heads[1].endTurn();await until(()=>fixture.heads[1].sent.length>1);
 expect(fixture.heads[1].sent[1]).toContain('second queued line');
 expect(first.stops).toBe(1);
 expect(deliveries('first queued line')).toBe(1);expect(deliveries('second queued line')).toBe(1);
});

it('"Send on current settings" lets go only what waits now: a later message waits again with a card of its own',async()=>{
 const {b,first}=await held('claude','now please');
 b.choose(card(b)!.id,1);
 await until(()=>first.sent.length===2);
 first.endTurn();await settle();
 // The poller still runs and the restart still waits: a new message is held again (never sent on stale settings unasked).
 b.send('and this one');await settle();
 expect(first.sent).toHaveLength(2);
 expect(card(b)?.choices?.map(c=>c.label)).toEqual([HOLD_RESTART_NOW,HOLD_SEND_NOW]);
 b.choose(card(b)!.id,1);
 await until(()=>first.sent.length===3);
 expect(first.sent[2]).toContain('and this one');
 expect(deliveries('now please')).toBe(1);expect(deliveries('and this one')).toBe(1);
});

it('a card whose hold already ended does nothing when picked late',async()=>{
 const {b,first}=await held('claude','late pick');
 const notice=card(b)!;
 // The work ends on its own: the message goes on the new model and the card leaves.
 b.endBackground('poller','completed',null);
 await until(()=>fixture.heads[1]?.sent.length);
 expect(card(b)).toBeUndefined();
 // A pick that was already on its way (the page still showed the card) is refused.
 expect(()=>b.choose(notice.id,1)).toThrow('No such question');
 await settle();
 expect(first.sent).toHaveLength(1);
 expect(deliveries('late pick')).toBe(1);
});

it('a folder move offers only "Restart now"; its folder moving after the card was drawn refuses the old process',async()=>{
 const {b,first}=await held('claude','not in the old folder');
 const notice=card(b)!;
 expect(notice.choices).toHaveLength(2);
 b.folderMoved({told:'your working folder changed',shown:'Working folder changed.'});
 expect(b.choose(notice.id,1)).toEqual({accepted:true});
 await settle();
 // Nothing went to the process in the old folder; a new card offers only the restart.
 expect(first.sent).toHaveLength(1);expect(first.stops).toBe(0);
 const again=card(b)!;
 expect(again.id).not.toBe(notice.id);
 expect(again.choices?.map(c=>c.label)).toEqual([HOLD_RESTART_NOW]);
 b.choose(again.id,0);
 await until(()=>fixture.heads[1]?.sent.length);
 expect(first.stops).toBe(1);
 expect(deliveries('not in the old folder')).toBe(1);
});

it('the app quitting with a message held leaves a plain notice with no buttons',async()=>{
 const {b}=await held('claude');
 const notice=card(b)!;
 await b.shutdown({tidy:false});
 const quit=b.records.find(r=>r.id===notice.id)!;
 expect(quit.text).toContain('the app quit first');
 expect(quit.choices).toBeUndefined();
 expect(b.appQuestions.has(notice.id)).toBe(false);
 // Moved from `Bot.shutdown` into `abandonSettingsHold` (CS-20): the hold and its 15 s check end with it.
 expect(b.settingsHold).toBeNull();
});

it('"Restart now" starts the new head only once the old process group is confirmed gone (CS-15)',async()=>{
 const {b,first}=await held('claude','after the old group');
 // The stopped work (the poller) still lives in the old group: no confirmation, even after the forced end.
 let alive=true;
 first.gone=()=>!alive;
 first.terminate=async()=>({killed:[],forced:true,alive});
 b.choose(card(b)!.id,0);
 await until(()=>JSON.stringify(b.records).includes('have not exited yet'));
 expect(fixture.heads).toHaveLength(1);
 expect(deliveries('after the old group')).toBe(0);
 // Once the group is gone the next message checks again and starts the new head on the new model.
 alive=false;
 b.send('now it is gone');
 await until(()=>fixture.heads[1]?.sent.length);
 expect(fixture.heads[1].config.model).toBe('new-model');
 expect(deliveries('now it is gone')).toBe(1);
 expect(deliveries('after the old group')).toBe(0);
});

it('a pick lets go only for the restart its card was about: a later change with new work asks again',async()=>{
 const {b}=await held('claude','first of two');
 b.send('second of two');await settle();
 b.choose(card(b)!.id,0);
 await until(()=>fixture.heads[1]?.sent.length);
 const second=fixture.heads[1];
 // The new head starts work of its own and the model changes again before the second message goes.
 poller(b,'claude','poller-2');
 b.configure({model:'newer-model'});
 second.endTurn();
 await until(()=>card(b));
 expect(card(b)!.choices?.map(c=>c.label)).toEqual([HOLD_RESTART_NOW,HOLD_SEND_NOW]);
 expect(second.stops).toBe(0);expect(fixture.heads).toHaveLength(2);
 expect(deliveries('second of two')).toBe(0);
 expect(deliveries('first of two')).toBe(1);
});
