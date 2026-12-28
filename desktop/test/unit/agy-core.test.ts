import {afterEach,expect,it,vi} from 'vitest';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {Bot} from '../../src/core/bot';
import {botPrompts} from '../../src/core/prompts';
import {AGY_CONVERSATION_GONE,AGY_SIGN_IN_FAILURE,agyUnnamedAction,agyUnsupportedFailure} from '../../src/core/agent/agy-acp-wire';
import {ProcessLedger} from '../../src/core/process/ledger';
import {mainProfile} from '../../src/core/store/workspace';
import {tempDir,until} from '../helpers';
const bots:Bot[]=[];
afterEach(async()=>{for(const b of bots.splice(0))await b.shutdown({tidy:false});});
const session='11111111-2222-4333-8444-555555555555';
function harness(full=false){
 const dir=tempDir('agy-recovery'),profile=mainProfile(dir),launches:any[]=[],events:any[]=[];
 mkdirSync(profile.storeDir,{recursive:true});const settings=join(profile.storeDir,'bot.json');
 writeFileSync(settings,JSON.stringify({engine:'agy',heads:{engines:['agy'],answerWith:'agy'},agyConversation:session}));
 const make=()=>{const b=new Bot({profile,launch:()=>({subagentHourCache:false,agyBypassPermissions:full,claudeBypassPermissions:!full,codexBypassPermissions:!full}),deferStartup:true,ledger:new ProcessLedger(join(dir,'ledger.json')),headConfig(){throw Error('No other agent');},agyConfig(_p,c){launches.push(c);return c;},prompts:()=>botPrompts({profile,engine:'agy'}),emit:e=>events.push(e),log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10});bots.push(b);return b;};
 const say=async(b:Bot)=>{const {turnId}=b.send('explicit next message');await until(()=>events.some(e=>e.type==='turn.finished'&&e.turnId===turnId));};
 return {make,launches,events,say,saved:()=>JSON.parse(readFileSync(settings,'utf8'))};
}
it('preserves failed resume identity and recovery across next message and restart',async()=>{
 const h=harness(),b=h.make(),head={pid:-1,running:false};(b as any).head=head;
 (b as any).onExit(head,{code:1,signal:null,stderr:'resume failed',expected:false,silent:true});
 expect(h.saved()).toMatchObject({agyConversation:session,agyRecovery:{sessionId:session,state:'resume-required'}});
 await h.say(b);expect(h.launches).toHaveLength(1);expect(h.launches[0]).toMatchObject({sessionId:session,resume:true});
 await b.shutdown({tidy:false});await h.say(h.make());expect(h.launches).toHaveLength(2);expect(h.launches[1]).toMatchObject({sessionId:session,resume:true});
 expect(h.saved()).toMatchObject({agyConversation:session,agyRecovery:{state:'resume-required'}});
});
// A conversation the profile no longer holds (ACP -32002) never comes back: the message goes again on a new one, once.
async function exitedWith(stderr:string,make:(b:any,head:any)=>any,relaunch=true){
 const h=harness(),b=h.make(),head={pid:-1,running:false};(b as any).head=head;
 const turn=make(b,head);(b as any).turn=turn;
 (b as any).onExit(head,{code:null,signal:'SIGTERM',stderr,expected:false,silent:true});
 // The retry starts a new agent through deliver(), which is async: wait for that launch.
 if(relaunch)await until(()=>h.launches.length>0,{what:'the new conversation launch'});
 // CS-08: fixed delay kept — proves that no launch happens; there is no event to wait for when nothing should start.
 else await new Promise(r=>setTimeout(r,50));
 return {h,turn};
}
const openTurn=(origin:string,guest=false)=>(b:any,head:any)=>{const t=b.newTurn(origin,'hello',null);t.open=true;t.head=head;t.sent=true;if(guest)t.guest=true;return t;};
it('a conversation missing from the profile (-32002) restarts on a new one and sends the message again',async()=>{
 const {h,turn}=await exitedWith(AGY_CONVERSATION_GONE,openTurn('user'));
 expect(turn.retried).toBe(true);expect(h.launches).toHaveLength(1);
 expect(h.launches[0].resume).toBe(false);expect(h.launches[0].sessionId).not.toBe(session);
 expect(h.saved().agyConversation).toBeUndefined();expect(h.saved().agyRecovery).toBeUndefined();
});
it('a call-in turn (a guest) also moves to a new conversation when the old one is gone',async()=>{
 const {h,turn}=await exitedWith(AGY_CONVERSATION_GONE,openTurn('tidy',true));
 expect(turn.retried).toBe(true);expect(h.launches).toHaveLength(1);expect(h.launches[0].resume).toBe(false);
});
it('any other failed resume keeps the conversation identity and does not start a new one',async()=>{
 for(const [stderr,origin] of [[AGY_SIGN_IN_FAILURE,'user'],[AGY_CONVERSATION_GONE,'background']] as const){
  const {h,turn}=await exitedWith(stderr,openTurn(origin),false);
  expect(turn.retried).toBeFalsy();expect(h.launches).toHaveLength(0);expect(h.saved()).toMatchObject({agyConversation:session});
 }
});
it('refuses engine selection and clears identity only on intentional new-session',async()=>{
 const h=harness(),b=h.make();await expect(b.setHeads(['agy'])).rejects.toThrow('pre-task policy barrier');
 (b as any).newSession();expect(h.saved().agyConversation).toBeUndefined();expect(h.saved().agyRecovery).toBeUndefined();
});
it('no allow rule, saved before or not, answers an ACP action without a tool name of its own',async()=>{
 const h=harness(),b=h.make(),answers:any[]=[];
 (b as any).alwaysAllowed=['Antigravity tool','execute'];
 const head={running:true,answer:(...args:any[])=>answers.push(args)};
 (b as any).ask(head,{kind:'permission',requestId:'acp:7',tool:agyUnnamedAction('execute'),noAlways:true,summary:'write a file',input:{}},null);
 expect(answers).toEqual([]);
 const card=(b as any).records.findLast((r:any)=>r.permissionTool===agyUnnamedAction('execute'));
 expect(card.choices.map((c:any)=>c.action)).toEqual(['allowOnce','deny']);
 b.choose(card.id,1);expect(answers[0][1]).toBe(false);
});

it('engine switching retains agy identity; only an intentional new chat clears it',()=>{
 const h=harness(),b=h.make();(b as any).becomeEngine('codex');expect(h.saved().agyConversation).toBe(session);
 (b as any).becomeEngine('agy');expect((b as any).session).toMatchObject({sessionId:session,started:true});
 (b as any).newSession();expect(h.saved().agyConversation).toBeUndefined();
});

it('rejects mixed-engine selection before runtime provisioning or partner startup',async()=>{
 const h=harness(),b=h.make();await expect(b.setHeads(['codex','agy'])).rejects.toThrow('Codex is not available');expect(h.launches).toEqual([]);expect(b.settingsView().engines).toEqual(['agy']);
});

it('successful agy handoff tags cannot route another engine',()=>{
 const h=harness(),b=h.make() as any,routes:string[]=[];
 const intercept=vi.spyOn(Bot.prototype as any,'route').mockImplementation(function(this:any,turn:any){routes.push(this.engine);turn.open=false;turn.resolve('stopped');return turn;});
 try {
  for(const target of ['claude','codex']){
   const turn=b.newTurn('app','offline regression',null);turn.reply.add({kind:'delta',text:`<handoff to="${target}" kind="task">offline fixture</handoff>`});
   b.finishTurn(turn,'done');
  }
  expect(routes).toEqual([]);expect(b.partner).toBeNull();expect(h.launches).toEqual([]);
 }finally{intercept.mockRestore();}
});
it('direct and stale partner execution cannot bypass the agy route barrier',()=>{
 const h=harness(),b=h.make() as any;
 for(const target of ['claude','codex']){
  expect(()=>b.makePartner(target)).toThrow('collaboration route');
  expect(()=>b.deliverTo(target,'offline',null)).toThrow('collaboration route');
 }
 const stale=h.make() as any;stale.options.primary=b;stale.engine='claude';b.partners.set('claude',stale);
 expect(()=>b.makePartner('claude')).toThrow('collaboration route');
 expect(()=>b.deliverTo('claude','offline',null)).toThrow('collaboration route');
 expect(()=>stale.route(stale.newTurn('app','offline',null))).toThrow('collaboration route');
 let sent=false;stale.head={running:true,send(){sent=true;}};expect(()=>stale.ensureHead()).toThrow('collaboration route');
 const pending=stale.newTurn('app','offline',null);pending.sent=true;pending.head=stale.head;stale.turn=pending;
 expect(stale.hearNow('must not steer',[])).toBe(false);b.tell('claude','must not queue',[]);expect(sent).toBe(false);expect(stale.pendingNote).toBeFalsy();stale.turn=null;stale.head=null;b.partners.clear();stale.options.primary=null;
 expect(h.launches).toEqual([]);
});
it('reverse Codex to agy routing is also blocked without affecting the legacy pair policy',()=>{
 const h=harness(),b=h.make() as any;b.becomeEngine('codex');b.headsSettings.engines=['codex'];
 expect(()=>b.deliverTo('agy','offline',null)).toThrow('collaboration route');
 expect(b.allowsEngineRoute('claude','codex')).toBe(true);expect(h.launches).toEqual([]);
});

it('restored conductor handoffs stop rather than dispatching a forbidden engine',()=>{
 const h=harness(),b=h.make() as any;
 const actions=b.conductor.replied('agy','offline',{to:'claude',kind:'task',task:'offline',decisionId:null},false,null);
 expect(actions.some((a:any)=>a.type==='ask')).toBe(true);
 b.conduct(actions);expect(b.partner).toBeNull();expect(b.conductor.records.every((r:any)=>r.state==='stopped')).toBe(true);expect(b.rounds).toBeNull();expect(h.launches).toEqual([]);
});

for(const full of [true,false]) it(`passes only the explicit Antigravity permission selection (${full}) into its head`,async()=>{
 const h=harness(full);await h.say(h.make());expect(h.launches[0]).toMatchObject({bypassPermissions:full,sessionId:session,resume:true});
});
it('a refused agy version is shown in its own words, not as a crash, and keeps the conversation',async()=>{
 for(const language of ['en','zh-Hant']){
  const {h,turn}=await exitedWith(agyUnsupportedFailure('2.0.0',language),openTurn('user'),false);
  const finished=h.events.find(e=>e.type==='turn.finished'&&e.turnId===turn.id);
  expect(JSON.stringify(h.events)).toContain('2.0.0');expect(JSON.stringify(h.events)).not.toContain('without finishing');
  expect(finished).toBeDefined();expect(h.launches).toHaveLength(0);expect(h.saved()).toMatchObject({agyConversation:session});
 }
});
