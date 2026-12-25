// An app-managed Antigravity worker's report waits for the commands run_command left running (user decision 2026-12-25):
// ending the run ends their process group. The real AgyWorkers, head, bridge and shells; only the ACP protocol is faked.
// The full-permission path (no sandbox-exec) with the platform named darwin, so it runs on the Linux host.
import {afterAll,afterEach,beforeAll,describe,expect,it,vi} from 'vitest';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
vi.mock('../../src/core/agent/agy-capabilities',()=>({agyWorkerRuntimeEnabled:()=>false}));
import {AgyAcpHead,agyInsertTiming} from '../../src/core/agent/agy-acp-head';
import {AGY_WAIT_WHILE_RUNNING,agyCommandYield} from '../../src/core/agent/agy-mcp';
import {AgyWorkers,agyBackgroundHold} from '../../src/core/agent/agy-workers';
import {until} from '../helpers';

const platform=Object.getOwnPropertyDescriptor(process,'platform')!;
beforeAll(()=>{Object.defineProperty(process,'platform',{...platform,value:'darwin'});});
afterAll(()=>{Object.defineProperty(process,'platform',platform);});
const managers:AgyWorkers[]=[],dirs:string[]=[];
const saved={hold:{...agyBackgroundHold},yield:{...agyCommandYield},insert:{...agyInsertTiming}};
afterEach(async()=>{
 for(const m of managers.splice(0))await m.close();
 for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});
 Object.assign(agyBackgroundHold,saved.hold);Object.assign(agyCommandYield,saved.yield);Object.assign(agyInsertTiming,saved.insert);
});
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
const gated=(n:string)=>`echo $$ > ${n}.pid; while [ ! -f ${n}.go ]; do sleep 0.02; done; echo ok > ${n}.done`;

async function setup(){
 agyCommandYield.graceMs=0;agyInsertTiming.waitMs=600_000;
 const dir=mkdtempSync(join(tmpdir(),'agy-hold-'));dirs.push(dir);
 const cwd=join(dir,'workspace'),home=join(dir,'profile');mkdirSync(cwd);mkdirSync(home);
 const prompts:string[]=[],reports:string[]=[],items:any[]=[];
 let head!:AgyAcpHead,pending:((ok:boolean)=>void)|undefined;
 const manager=new AgyWorkers({command:'/never-spawned',cwd,acpHome:home,sessionId:'owner',resume:false},item=>{items.push(item);},(_id,text)=>{reports.push(text);},(config,handlers)=>{
  mkdirSync(config.acpHome!,{recursive:true});
  head=new AgyAcpHead(config,handlers as any);
  (head as any).start=()=>{
   void (head as any).connectTools(cwd,config.acpHome!);
   (head as any).protocol={fullPermissionActive:true,interrupt(){},close(){},
    send:(text:string)=>{(head as any).bridge.beginTurn();prompts.push(text);return new Promise<boolean>(r=>{pending=r;});}};
  };
  return head;
 });
 managers.push(manager);
 const task=await manager.tool('app_handoff',{instructions:'build it'});
 const bridge=()=>(head as any).bridge;
 const call=async(name:string,args:Record<string,unknown>)=>(await bridge().rpc('tools/call',{name,arguments:args})).content.map((c:any)=>c.text as string).join('\n') as string;
 const file=(name:string)=>join(cwd,name);
 /** A command that is at work, then backgrounded as for words. */
 const background=async(n:string)=>{
  const result=call('run_command',{command:gated(n)});
  const pid=Number(await until(()=>existsSync(file(`${n}.pid`))&&readFileSync(file(`${n}.pid`),'utf8').trim(),{what:`${n} pid`}));
  bridge().hurryCommands();
  const text=await result;
  return {pid,statusFile:JSON.parse(text.split('\n{')[0]!.split('\n')[0]!).statusFile as string,go:()=>writeFileSync(file(`${n}.go`),''),done:()=>existsSync(file(`${n}.done`))};
 };
 /** The turn under way ends normally, saying `text`. */
 const end=(text:string)=>{const r=pending!;pending=undefined;
  if(text)(head as any).protocolItem({kind:'delta',text});
  (head as any).protocolItem({kind:'result',ok:true,how:'normal',text:'',error:'',subtype:'end_turn'});r(true);};
 const state=()=>manager.list()[0]!.state;
 const prompted=(n:number)=>until(()=>prompts.length>=n,{what:`prompt ${n}`});
 const reported=()=>until(()=>reports.length,{what:'the report'});
 const say=(message:string)=>manager.tool('app_send_message',{task_id:task.task_id,run:1,message});
 const stop=()=>manager.tool('app_cancel_task',{task_id:task.task_id,run:1});
 await prompted(1);
 return {manager,prompts,reports,items,call,background,end,state,prompted,reported,say,stop,head:()=>head};
}

describe('an Antigravity worker with a command in the background',()=>{
 it('is held until the command ends, then told how it ended, and reports once',async()=>{
  const h=await setup();
  const a=await h.background('a');
  h.end('still building');
  // Shown while the run is held, not when the command ends.
  expect(h.items.some(i=>i.kind==='subagentText'&&i.text==='still building')).toBe(true);
  expect(h.state()).toBe('running');expect(h.reports).toEqual([]);expect(alive(a.pid)).toBe(true);
  a.go();
  await h.prompted(2);
  expect(h.prompts[1]).toContain('has ended');expect(h.prompts[1]).toContain('exit 0');expect(h.prompts[1]).toContain(a.statusFile);
  expect(a.done()).toBe(true);
  h.end('it built');
  await h.reported();
  expect(h.reports).toHaveLength(1);expect(h.reports[0]).toContain('it built');expect(h.reports[0]).not.toContain('still building');
  expect(h.prompts).toHaveLength(2);
 });

 it('says the command ended when the turn told so writes nothing',async()=>{
  const h=await setup();
  const a=await h.background('a');
  h.end('still building');
  a.go();
  await h.prompted(2);
  h.end('');
  await h.reported();
  expect(h.reports[0]).toContain('still building');expect(h.reports[0]).toContain('has ended since');expect(h.reports[0]).toContain('exit 0');
 });

 it('takes words at once as its next prompt, once, while the command goes on',async()=>{
  const h=await setup();
  const a=await h.background('a');
  h.end('waiting');
  await h.say('how is it going?');
  await h.prompted(2);
  expect(h.prompts[1]).toBe('how is it going?');expect(alive(a.pid)).toBe(true);
  // Words during that turn, which ends without reading them: the next prompt.
  await h.say('and the tests?');
  h.end('still going');
  await h.prompted(3);
  expect(h.prompts[2]).toBe('and the tests?');expect(h.reports).toEqual([]);expect(alive(a.pid)).toBe(true);
  h.end('running them after');
  expect(h.state()).toBe('running');
  a.go();
  await h.prompted(4);
  h.end('done');
  await h.reported();
  expect(h.reports).toHaveLength(1);
  expect(h.prompts.join('\n').match(/how is it going|and the tests/g)).toHaveLength(2);
 });

 it('Stop while held ends the command, with no further prompt',async()=>{
  const h=await setup();
  const a=await h.background('a');
  h.end('waiting');
  await h.stop();
  await until(()=>!alive(a.pid),{what:'the command to end'});
  expect(a.done()).toBe(false);expect(h.prompts).toHaveLength(1);
 });

 it('is not held past the limit: the command is stopped and the report says so',async()=>{
  agyBackgroundHold.maxMs=1_000;
  const h=await setup();
  const a=await h.background('a');
  h.end('the server is up');
  await h.reported();
  expect(h.reports[0]).toContain('the server is up');expect(h.reports[0]).toMatch(/app stopped this run's background command/);
  expect(alive(a.pid)).toBe(false);expect(a.done()).toBe(false);expect(h.prompts).toHaveLength(1);
 });

 it('is refused app_wait, which would end the run and the command with it',async()=>{
  const h=await setup();
  const a=await h.background('a');
  expect(await h.call('app_wait',{label:'x',command:'true'})).toBe(AGY_WAIT_WHILE_RUNNING);
  expect(alive(a.pid)).toBe(true);
  a.go();
 });

 it('is told of a command that ended during its turn, unless it has read the status file since',async()=>{
  const h=await setup();
  const a=await h.background('a');
  a.go();
  await until(()=>/^status: exited/.test(readFileSync(a.statusFile,'utf8'))&&!(h.head() as any).bridge.backgroundRunning().length,{what:'a to end'});
  h.end('still running, I think');
  expect(h.state()).toBe('running');
  await h.prompted(2);
  const b=await h.background('b');
  b.go();
  await until(()=>!(h.head() as any).bridge.backgroundRunning().length,{what:'b to end'});
  expect(await h.call('run_command',{command:`cat '${b.statusFile}'`})).toContain('status: exited 0');
  h.end('both built');
  await h.reported();
  expect(h.prompts).toHaveLength(2);expect(h.reports[0]).toContain('both built');
 });

 it('with no background command ends with its turn, as before',async()=>{
  const h=await setup();
  await h.call('run_command',{command:'true'});
  h.end('nothing to wait for');
  await h.reported();
  expect(h.prompts).toHaveLength(1);expect(h.reports[0]).toContain('nothing to wait for');
 });
});
