// An Antigravity head takes your message into its turn at its next tool call (agy-mid-turn-insert.test.ts): until
// then the line says "Queued" and the message waits in the bot's queue; once delivered it is inserted like Claude's
// and Codex's; a turn that ends without another tool call sends it as the next turn, once.
import {afterEach,expect,it,vi} from 'vitest';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const fixture=vi.hoisted(()=>{
 const heads:any[]=[];
 class Head {
  running=false;pid=0;exited=Promise.resolve();completionDependencies:any[]=[];sent:string[]=[];steered:string[]=[];
  constructor(readonly config:any,readonly handlers:any){heads.push(this);}
  start(){this.running=true;queueMicrotask(()=>this.handlers.onItem({kind:'init',sessionId:this.config.sessionId}));}
  send(text:string){this.sent.push(text);}
  steer(text:string){this.steered.push(text);return true;}
  endTurn(){this.handlers.onItem({kind:'result',ok:true,text:'Finished',subtype:'end_turn'});}
  finish(){this.running=false;this.handlers.onExit({code:0,signal:null,stderr:'',expected:true,silent:false});}
  async terminate(){this.finish();return {killed:[],forced:false};}
 }
 return {heads,Head};
});
vi.mock('../../src/core/agent/head',async original=>{ const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {...await original<any>(),ClaudeHead:class extends fixture.Head{ readonly engine = 'claude' as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); } }}; });
vi.mock('../../src/core/agent/codex',async original=>{ const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {...await original<any>(),CodexHead:class extends fixture.Head{ readonly engine = 'codex' as const; readonly capabilities = HEAD_CAPABILITIES.codex; }}; });
vi.mock('../../src/core/agent/agy-acp-verify', () => ({ verifyAcpRuntime() {} }));
vi.mock('../../src/core/agent/agy-acp-head',async()=>{const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter');return {AgyAcpHead:class extends fixture.Head{
 readonly engine='agy' as const;readonly capabilities=HEAD_CAPABILITIES.agy;
 offered:{id:string,text:string}[]=[];withdrawn:string[]=[];
 offerInsert(id:string,text:string){this.offered.push({id,text});return true;}
 withdrawInsert(id:string){this.withdrawn.push(id);this.offered=this.offered.filter(o=>o.id!==id);return true;}
 deliver(){for(const {id} of this.offered.splice(0))this.handlers.onItem({kind:'inserted',id});}
}};});
import {Bot} from '../../src/core/bot';
import {mainProfile} from '../../src/core/store/workspace';
import {botPrompts} from '../../src/core/prompts';
import {CodexThreads} from '../../src/core/agent/codex';
import {tempDir,until} from '../helpers';
const bots:Bot[]=[];
afterEach(async()=>{for(const b of bots.splice(0))await b.shutdown({tidy:false});fixture.heads.length=0;});
function make(engine:'claude'|'codex'|'agy'){
 const folder=tempDir('agy-insert-ux'),profile=mainProfile(folder);mkdirSync(profile.storeDir,{recursive:true});
 writeFileSync(join(profile.storeDir,'bot.json'),JSON.stringify({engine,model:'m',agyModel:'m',heads:{engines:[engine],answerWith:engine,codexModel:'m'}}));
 const b=new Bot({profile,deferStartup:true,ledger:{record(){},forget(){}} as any,
 headConfig(_p,c){return {...c,command:'/never-spawn',cwd:folder,allowedTools:[]};},
 agyConfig(_p,c){return {...c,transport:'acp',command:'/never-spawn'};},
 codexConfig(_p,c){return {command:'/never-spawn',cwd:folder,threads:new CodexThreads(join(folder,'threads')),sessionId:c.sessionId,resume:c.resume,model:c.codexModel,effort:c.effort,instructions:c.systemPrompt,workerInstructions:null};},
 prompts:(engine,heads)=>botPrompts({profile,engine,heads}),emit(){},log(){},idleMs:600000,approvalTimeoutMs:1000,interruptGraceMs:10});bots.push(b);return b;
}
const settle=()=>new Promise(r=>setImmediate(r));
async function working(engine:'claude'|'codex'|'agy'){
 const b=make(engine);
 b.send('first');await until(()=>fixture.heads[0]?.sent.length);
 return {b,head:fixture.heads[0]};
}
const line=(b:Bot,text:string)=>b.snapshot().messages.find((m:any)=>m.role==='user'&&m.text.includes(text)) as any;

it('a message while Antigravity works is offered to its turn and shows Queued until delivered',async()=>{
 const {b,head}=await working('agy');
 b.send('*web search 一下');await settle();
 expect(head.offered).toHaveLength(1);expect(head.offered[0].text).toContain('web search 一下');
 expect(line(b,'web search').queued).toBe(true);
 head.deliver();
 await until(()=>!line(b,'web search').queued);
 head.endTurn();await settle();await settle();
 // Delivered into the turn: never sent again as a turn of its own.
 expect(head.sent).toHaveLength(1);
 // The reply shows after the line it now answers.
 const roles=b.snapshot().messages.map((m:any)=>m.role==='user'?m.text:m.role);
 expect(roles.indexOf('*web search 一下')).toBeLessThan(roles.lastIndexOf('bot'));
});

it('an offered message not delivered by the end of the turn is sent as the next turn, once',async()=>{
 const {b,head}=await working('agy');
 b.send('second');await settle();
 expect(head.offered).toHaveLength(1);
 head.offered.length=0; // the head drops what it did not deliver when the turn ends
 head.endTurn();
 await until(()=>head.sent.length>1);
 expect(head.sent[1]).toContain('second');
 // The turn that sends it as its own takes the offer back, so nothing delivers it a second time.
 expect(head.withdrawn).toHaveLength(1);
 head.deliver();await settle();
 expect(head.sent).toHaveLength(2);
 await until(()=>!line(b,'second').queued);
});

it('taking back a queued message withdraws its offer',async()=>{
 const {b,head}=await working('agy');
 b.send('second');await settle();
 const waiting=(b as any).queue[0];
 await b.stop(waiting.id);
 expect(head.withdrawn).toHaveLength(1);
 head.deliver();await settle();
 expect(head.offered).toHaveLength(0);
});

// A picture the bot cannot view (here a type no model reads) on these paths too.
const unseen=()=>{const path=join(tempDir('unseen'),'photo.heic');writeFileSync(path,'heic');return path;};
const notices=(b:Bot)=>b.snapshot().messages.filter((m:any)=>m.role==='notice'&&m.text.includes('could not view')&&m.text.includes('photo.heic'));

it('a line steered into Claude’s turn names the picture it cannot view',async()=>{
 const {b,head}=await working('claude');
 b.send('look',{files:[unseen()]});
 await until(()=>head.sent.length>1);await settle();
 expect(notices(b)).toHaveLength(1);
});

it('a line with a picture Antigravity cannot view is not slipped into the turn under way',async()=>{
 const {b,head}=await working('agy');
 b.send('look',{files:[unseen()]});await settle();
 expect(head.offered).toHaveLength(0);
 expect(line(b,'look').queued).toBe(true);
});

it('the picture is named once for a line, sent again after a failed resume or to the other head',async()=>{
 const b=make('claude');
 b.send('look',{files:[unseen()]});await until(()=>fixture.heads[0]?.sent.length);await settle();
 const first=fixture.heads[0];
 first.running=false;first.handlers.onExit({code:1,signal:null,stderr:'No conversation found',expected:false,silent:true});
 await until(()=>fixture.heads[1]?.sent.length);await settle();
 expect(notices(b)).toHaveLength(1);
 const other=(b as any).makePartner('codex') as Bot;
 (other as any).delivery.sayMissed({userId:line(b,'look').id},['photo.heic']);
 expect(notices(b)).toHaveLength(1);
});
