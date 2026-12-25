// Words for an Antigravity turn while run_command waits on a long command (user report 2026-12-25, "sleep 590"): the call
// answers at once, the command going on in the background, and the words ride on that result. Real shells through the
// full-permission path (no sandbox-exec), with the platform named darwin so the same test runs on the Linux host.
import {afterAll,afterEach,beforeAll,expect,it,vi} from 'vitest';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
vi.mock('../../src/core/agent/agy-capabilities',()=>({agyWorkerRuntimeEnabled:()=>false}));
import {AgyAcpHead,agyInsertTiming} from '../../src/core/agent/agy-acp-head';
import {agyCommandYield} from '../../src/core/agent/agy-mcp';
import {until} from '../helpers';

const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
beforeAll(()=>{Object.defineProperty(process,'platform',{...platform,value:'darwin'});});
afterAll(()=>{Object.defineProperty(process,'platform',platform);});
const heads:AgyAcpHead[]=[],dirs:string[]=[];
const savedYield={...agyCommandYield},savedInsert={...agyInsertTiming};
afterEach(async()=>{
 await Promise.all(heads.splice(0).map(h=>h.terminate()));
 for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});
 Object.assign(agyCommandYield,savedYield);Object.assign(agyInsertTiming,savedInsert);
});
const settle=()=>new Promise<void>(r=>setImmediate(r));
type Reply={words:string;ran:{exitCode:number|null;output:string;running?:boolean;statusFile?:string}};

async function setup({full=true,worker=true,wait=true}={}){
 agyInsertTiming.waitMs=600_000;
 const dir=mkdtempSync(join(tmpdir(),'agy-yield-'));dirs.push(dir);
 const cwd=join(dir,'workspace'),home=join(dir,'profile');mkdirSync(cwd);mkdirSync(home);
 const items:any[]=[],waits:unknown[]=[];
 const head=new AgyAcpHead({command:'/never-spawned',cwd,acpHome:home,sessionId:'owner',resume:false,worker,canStartReport:()=>true,
  workerNotify:()=>({}),
  ...(wait?{workerWait:async(args:Record<string,unknown>)=>{waits.push(args);return {waiting:true};}}:{})},{onItem(item:any){items.push(item);},onExit(){}});
 heads.push(head);
 await (head as any).connectTools(cwd,home);
 const bridge=(head as any).bridge;
 (head as any).protocol={fullPermissionActive:full,send:()=>{bridge.beginTurn();return new Promise<boolean>(()=>{});},interrupt(){},close(){}};
 head.send('the task','t1');await settle();
 const call=async(command:string):Promise<Reply>=>{
  const r=await bridge.rpc('tools/call',{name:'run_command',arguments:{command}});
  const [first,...rest]=r.content.map((c:any)=>c.text as string);
  let ran:Reply['ran'];try{ran=JSON.parse(first);}catch{ran={exitCode:null,output:first};}
  return {words:rest.join('\n'),ran};
 };
 const file=(name:string)=>join(cwd,name);
 const started=(name:string)=>until(()=>existsSync(file(name)),{what:name});
 const exited=(path:string)=>until(()=>{const s=readFileSync(path,'utf8');return /^status: exited 0/.test(s)&&s;},{what:'the exit in the status file'});
 return {head,bridge,items,waits,call,file,started,exited,inserted:()=>items.filter(i=>i.kind==='inserted')};
}
const gated=(n:string,go='go')=>`touch ${n}; while [ ! -f ${go} ]; do sleep 0.02; done; echo ok > ${n}.done; echo finished-${n}`;

it('words for a waiting command: it answers at once with them, and the command still finishes',async()=>{
 agyCommandYield.graceMs=50;
 const h=await setup();
 const call=h.call(gated('a'));
 await h.started('a');
 expect(h.head.offerInsert('m1','also check the README')).toBe(true);
 const {words,ran}=await call;
 expect(ran.running).toBe(true);expect(ran.exitCode).toBeNull();
 expect(ran.output).toMatch(/still running in background after \d+s/);
 expect(words).toContain('also check the README');
 expect(h.inserted()).toEqual([{kind:'inserted',id:'m1'}]);
 expect(existsSync(h.file('a.done'))).toBe(false);
 writeFileSync(h.file('go'),'');
 expect(await h.exited(ran.statusFile!)).toContain('finished-a');
 expect(readFileSync(h.file('a.done'),'utf8')).toBe('ok\n');
});

it('a command started with words unread yields after its grace; a short one still answers with its own output',async()=>{
 const h=await setup();
 h.head.offerInsert('m1','first words');
 const short=await h.call('printf hi');
 expect(short.ran).toEqual({exitCode:0,output:'hi'});
 expect(short.words).toContain('first words');
 agyCommandYield.graceMs=50;
 h.head.offerInsert('m2','second words');
 const long=await h.call(gated('b'));
 expect(long.ran.running).toBe(true);
 expect(long.words).toContain('second words');expect(long.words).not.toContain('first words');
 writeFileSync(h.file('go'),'');
 await h.exited(long.ran.statusFile!);
});

it('every command waiting in parallel yields; the words are on one result only',async()=>{
 agyCommandYield.graceMs=50;
 const h=await setup();
 const calls=[h.call(gated('a')),h.call(gated('b'))];
 await h.started('a');await h.started('b');
 h.head.offerInsert('m1','stop and look');
 const replies=await Promise.all(calls);
 expect(replies.map(r=>r.ran.running)).toEqual([true,true]);
 expect(replies.filter(r=>r.words.includes('stop and look'))).toHaveLength(1);
 expect(h.inserted()).toHaveLength(1);
 writeFileSync(h.file('go'),'');
 for(const r of replies)await h.exited(r.ran.statusFile!);
});

it('with no words a command is waited for to its end, and so is one after the words were read',async()=>{
 agyCommandYield.graceMs=0;
 const h=await setup();
 expect((await h.call('sleep 0.3; printf done')).ran).toEqual({exitCode:0,output:'done'});
 h.head.offerInsert('m1','read me');
 expect((await h.call('true')).words).toContain('read me');
 expect((await h.call('sleep 0.3; printf again')).ran).toEqual({exitCode:0,output:'again'});
});

it('words run nothing that is not approved: an unapproved command is refused, a pending approval stays pending',async()=>{
 agyCommandYield.graceMs=0;
 const h=await setup({full:false});
 h.head.offerInsert('m1','hurry');
 expect((await h.call('echo no > denied')).ran.output).toMatch(/No matching single-action user approval/);
 expect(existsSync(h.file('denied'))).toBe(false);
 const waiting=h.bridge.rpc('tools/call',{name:'app_wait',arguments:{command:'true'}});
 const request=await until(()=>h.items.find(i=>i.kind==='permission'),{what:'the approval card'});
 h.head.offerInsert('m2','hurry more');
 await settle();
 expect(h.waits).toEqual([]);expect(h.bridge.pendingApprovals.size).toBe(1);
 h.head.answer(request.requestId,false,{});
 expect((await waiting).isError).toBe(true);
 expect(h.waits).toEqual([]);
});

it.each([
 ['a worker with app_wait',{},true],['a worker without app_wait',{wait:false},true],['the coordinator',{worker:false},false],
])('the backgrounded result of %s says what becomes of the command',async(_who,options,held)=>{
 agyCommandYield.graceMs=0;
 const h=await setup(options);
 const call=h.call(gated('a'));
 h.head.offerInsert('m1','how is it going');
 const {output}=(await call).ran;
 expect(output.includes('You need not wait or poll for it: you may end your turn, and the app then holds your report (up to about 50 minutes) and tells you when the command ends (past your prompt cache window, if one is set, the result goes to your owner instead). Stop cancels it.')).toBe(held);
 expect(output.includes('Do other work meanwhile; Stop cancels it.')).toBe(!held);
 expect(output).not.toContain('app_wait');
 writeFileSync(h.file('go'),'');
});

it('the status file of a silent background command goes on counting',async()=>{
 agyCommandYield.graceMs=0;agyCommandYield.beatMs=100;
 const h=await setup();
 const call=h.call(gated('a'));
 h.head.offerInsert('m1','how is it going');
 const path=(await call).ran.statusFile!;
 expect(await until(()=>/elapsed: [1-9]\d*s/.test(readFileSync(path,'utf8')),{what:'elapsed to move'})).toBe(true);
 writeFileSync(h.file('go'),'');
 await h.exited(path);
});
