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
import {WorkerCore,type WorkerCoreFactory} from '../../src/core/worker-core';
import {WAIT_WAKE_LEAD} from '../../src/core/prompt-arch/notes';
import {BotWaits,type WaitsHost} from '../../src/core/bot/waiting-rows';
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
// CS-08: fixed delay kept — it proves that a run has NOT ended after its limit's time, so there is no event to wait for.
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const gated=(n:string)=>`echo $$ > ${n}.pid; while [ ! -f ${n}.go ]; do sleep 0.02; done; echo ok > ${n}.done`;

async function setup(window?:number,core?:WorkerCoreFactory){
 agyCommandYield.graceMs=0;agyInsertTiming.waitMs=600_000;
 const dir=mkdtempSync(join(tmpdir(),'agy-hold-'));dirs.push(dir);
 const cwd=join(dir,'workspace'),home=join(dir,'profile');mkdirSync(cwd);mkdirSync(home);
 const prompts:string[]=[],reports:string[]=[],items:any[]=[];
 let head!:AgyAcpHead,pending:((ok:boolean)=>void)|undefined;
 const manager=new AgyWorkers({command:'/never-spawned',cwd,acpHome:home,sessionId:'owner',resume:false,...(window?{cacheWindowMs:()=>window}:{})},item=>{items.push(item);},(_id,text)=>{reports.push(text);},(config,handlers)=>{
  mkdirSync(config.acpHome!,{recursive:true});
  head=new AgyAcpHead(config,handlers as any);
  (head as any).start=()=>{
   void (head as any).connectTools(cwd,config.acpHome!);
   (head as any).protocol={fullPermissionActive:true,interrupt(){},close(){},
    send:(text:string)=>{(head as any).bridge.beginTurn();prompts.push(text);(head as any).protocolItem({kind:'init',sessionId:'conversation'});return new Promise<boolean>(r=>{pending=r;});}};
  };
  return head;
 },core);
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
 /** The turn under way ends (normally unless `how` says), saying `text`. */
 const end=(text:string,how:'normal'|'error'='normal')=>{const r=pending!;pending=undefined;
  if(text)(head as any).protocolItem({kind:'delta',text});
  (head as any).protocolItem({kind:'result',ok:how==='normal',how,text:'',error:how==='normal'?'':'it broke',subtype:'end_turn'});r(true);};
 const state=()=>manager.list()[0]!.state;
 const prompted=(n:number)=>until(()=>prompts.length>=n,{what:`prompt ${n}`});
 const reported=()=>until(()=>reports.length,{what:'the report'});
 /** The coordinator has read the report: the worker may be written to again. */
 const accept=()=>{manager.beginReport(task.task_id,1);manager.finishReport(task.task_id,1,true);};
 const say=(message:string)=>manager.tool('app_send_message',{task_id:task.task_id,run:1,message});
 const stop=()=>manager.tool('app_cancel_task',{task_id:task.task_id,run:1});
 const bridgeNow=bridge;
 /** What the worker's row was last told it waits for. */
 const waitingLines=()=>items.filter(i=>i.kind==='subagentWaitingOn').map(i=>i.on);
 await prompted(1);
 return {manager,prompts,reports,items,bridge:bridgeNow,waitingLines,call,background,end,state,prompted,reported,accept,say,stop,head:()=>head};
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

 it('is told of a command that ended during its turn, though it read the status file',async()=>{
  const h=await setup();
  const a=await h.background('a');
  a.go();
  await until(()=>!h.bridge().backgroundRunning().length,{what:'a to end'});
  expect(await h.call('run_command',{command:`cat '${a.statusFile}'`})).toContain('status: exited 0');
  h.end('still running, I think');
  expect(h.state()).toBe('running');
  await h.prompted(2);
  h.end('it built');
  await h.reported();
  expect(h.prompts).toHaveLength(2);expect(h.reports[0]).toContain('it built');
 });

 it('counts the limit from the oldest command still running',async()=>{
  agyBackgroundHold.maxMs=4_000;
  const h=await setup();
  const started=Date.now();
  const a=await h.background('a');
  await sleep(2_000);
  const b=await h.background('b');
  h.end('both at work');
  a.go();
  await h.prompted(2);
  h.end('b goes on');
  // Past the first command's limit, within the second's.
  await sleep(started+4_800-Date.now());
  expect(h.reports).toEqual([]);expect(h.state()).toBe('running');expect(alive(b.pid)).toBe(true);
  await h.reported();
  expect(h.reports[0]).toContain('did not finish');expect(h.reports[0]).toContain('b.pid; while');
  expect(alive(b.pid)).toBe(false);
 });

 it('is told when one command ends while another runs, each once',async()=>{
  const h=await setup();
  const a=await h.background('a'),b=await h.background('b');
  h.end('both at work');
  a.go();
  await h.prompted(2);
  expect(h.prompts[1]).toContain(a.statusFile);expect(h.prompts[1]).toContain('Still running');
  expect(h.prompts[1]).toContain(`pid ${b.pid}`);expect(h.prompts[1]).toContain('kill -- -<pid>');
  expect(h.prompts[1]).not.toContain('then give your final report');expect(alive(b.pid)).toBe(true);
  h.end('a built, b goes on');
  expect(h.state()).toBe('running');expect(h.reports).toEqual([]);expect(h.prompts).toHaveLength(2);
  b.go();
  await h.prompted(3);
  expect(h.prompts[2]).toContain(b.statusFile);expect(h.prompts[2]).not.toContain(a.statusFile);
  expect(h.prompts[2]).toContain('then give your final report');
  h.end('both built');
  await h.reported();
  expect(h.reports).toHaveLength(1);expect(h.prompts).toHaveLength(3);
 });

 it.each(['the limit','Stop'])('shows no old waiting line in the run after %s',async cause=>{
  if(cause==='the limit')agyBackgroundHold.maxMs=800;
  const h=await setup();
  await h.background('a');
  h.end('waiting');
  expect(h.waitingLines().at(-1)).toMatchObject({kind:'command',outputFile:expect.stringMatching(/\.txt$/)});
  if(cause==='Stop')await h.stop();else{await h.reported();h.accept();}
  await h.say('and now?');
  await h.prompted(2);
  expect(h.waitingLines().at(-1)).toBeNull();
 });

 it('stopped by the limit during a turn: the turn finishes, then the report says so',async()=>{
  agyBackgroundHold.maxMs=800;
  const h=await setup();
  const a=await h.background('a');
  h.end('waiting');
  await h.say('how is it going?');
  await h.prompted(2);
  await sleep(1_200);
  expect(h.reports).toEqual([]);expect(alive(a.pid)).toBe(true);
  h.end('nearly there');
  await h.reported();
  expect(h.reports[0]).toContain('nearly there');expect(h.reports[0]).toContain('did not finish');
  expect(alive(a.pid)).toBe(false);expect(h.prompts).toHaveLength(2);
 });

 it('a turn that fails while held ends the run and the command',async()=>{
  const h=await setup();
  const a=await h.background('a');
  h.end('waiting');
  await h.say('how is it going?');
  await h.prompted(2);
  h.end('','error');
  await h.reported();
  await until(()=>!alive(a.pid),{what:'the command to end'});
  expect(a.done()).toBe(false);expect(h.prompts).toHaveLength(2);
 });

 it('is refused app_wait when a command went to the background while its approval was open',async()=>{
  const h=await setup();
  const protocol=(h.head() as any).protocol;
  protocol.fullPermissionActive=false;
  const waiting=h.call('app_wait',{label:'x',command:'true'});
  await until(()=>h.bridge().pendingApprovals.size===1,{what:'the approval card'});
  protocol.fullPermissionActive=true;
  const a=await h.background('a');
  h.bridge().answer([...h.bridge().pendingApprovals.keys()][0],true);
  expect(await waiting).toBe(AGY_WAIT_WHILE_RUNNING);
  expect(alive(a.pid)).toBe(true);
 });

 it('can stop the command as the app_wait refusal says, and then wait',async()=>{
  const h=await setup();
  const a=await h.background('a');
  expect(await h.call('app_wait',{label:'x',command:'true'})).toContain('kill -- -<pid>');
  await h.call('run_command',{command:`kill -- -${a.pid}`});
  await until(()=>!h.bridge().backgroundRunning().length,{what:'the command to be gone'});
  expect(alive(a.pid)).toBe(false);
  expect(await h.call('app_wait',{label:'x',command:'true'})).not.toBe(AGY_WAIT_WHILE_RUNNING);
 });

 it('with no background command ends with its turn, as before',async()=>{
  const h=await setup();
  await h.call('run_command',{command:'true'});
  h.end('nothing to wait for');
  await h.reported();
  expect(h.prompts).toHaveLength(1);expect(h.reports[0]).toContain('nothing to wait for');expect(h.waitingLines()).toEqual([null]);
 });
 it('past its cache window the model is not woken: one report carries the result, once nothing runs',async()=>{
  const h=await setup(600_000);
  const a=await h.background('a'),b=await h.background('b');
  h.end('both running');
  const now=Date.now.bind(Date),clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+600_001);
  try{
   a.go();
   await until(()=>h.bridge().backgroundRunning().length===1,{what:'the first command to end'});
   expect(alive(b.pid)).toBe(true);expect(h.reports).toEqual([]);
   b.go();
   await h.reported();
  }finally{clock.mockRestore();}
  expect(h.prompts).toHaveLength(1);
  expect(h.reports).toHaveLength(1);
  for(const part of ['cache has gone cold','a.done','b.done','status: exited 0','both running','build it'])expect(h.reports[0]).toContain(part);
  expect(a.done()&&b.done()).toBe(true);
 },30_000);
 const late=async(h:Awaited<ReturnType<typeof setup>>,go:()=>void)=>{
  const now=Date.now.bind(Date),clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+600_001);
  try{go();await h.reported();}finally{clock.mockRestore();}
 };

 it('a late report carries the output itself, not a status file that goes with the run',async()=>{
  const h=await setup(600_000);
  const a=await h.background('a');
  h.end('running');
  await late(h,a.go);
  expect(h.reports[0]).not.toContain(a.statusFile);
  expect(h.reports[0]).toContain('status: exited 0');
 },30_000);

 it('a late end in a run with its own app_wait is not parked with the report',async()=>{
  let core!:WorkerCore;
  const h=await setup(600_000,options=>core=new WorkerCore({...options,waits:{create:()=>'routine-1',cancel(){}}}));
  await core.registerWait(h.manager.list()[0]!.id,{label:'remote job',command:'true',handover:'collect x'});
  const a=await h.background('a');
  h.end('waiting');
  const now=Date.now.bind(Date),clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+600_001);
  try{a.go();await until(()=>h.state()!=='running',{what:'the run to end'});}finally{clock.mockRestore();}
  const id=h.manager.list()[0]!.id;
  expect(core.get(id)!.report.text).not.toContain('status: exited 0');
  expect(core.get(id)!.engineData.watched).toMatchObject({running:[]});
  core.releaseWait(id,'routine-1','the wait is over');
  // Offered again every few seconds; a report in the coordinator's line is read before the end is added to it.
  await until(()=>{h.accept();return core.get(id)!.report.text!.includes('status: exited 0');},{what:'the late end',timeout:20_000});
 },30_000);
 /** A late end held behind the run's own app_wait, offered and not yet taken. */
 const behindWait=async()=>{
  let core!:WorkerCore;
  const h=await setup(600_000,options=>core=new WorkerCore({...options,waits:{create:()=>'routine-1',cancel(){}}}));
  const id=h.manager.list()[0]!.id;
  await core.registerWait(id,{label:'remote job',command:'true',handover:'collect x'});
  const a=await h.background('a');
  h.end('waiting');
  const now=Date.now.bind(Date),clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+600_001);
  try{a.go();await until(()=>h.state()!=='running',{what:'the run to end'});}finally{clock.mockRestore();}
  return {h,id,core};
 };

 it('keeps an end not taken yet in the record when a later run ends',async()=>{
  const {h,id,core}=await behindWait();
  await core.sendToWorker(id,`${WAIT_WAKE_LEAD}is over)`);
  await h.prompted(2);
  h.end('collected');
  await until(()=>h.state()!=='running',{what:'the woken run to end'});
  expect(JSON.stringify(core.get(id)!.engineData.watched)).toContain('status: exited 0');
 },30_000);

 it('stopped while such an end still waits: said to be stopped, not to be started again',async()=>{
  const {h,id,core}=await behindWait();
  await core.stopWorker(id);
  await until(()=>{h.accept();return core.get(id)!.report.text!.includes('status: exited 0');},{what:'the late end',timeout:20_000});
  expect(core.get(id)!.report.text).toContain('This worker was stopped');
  expect(core.get(id)!.report.text).not.toContain('Start a fresh worker');
 },30_000);

 it('a late end the owner has taken leaves the record',async()=>{
  const {h,id,core}=await behindWait();
  expect(JSON.stringify(core.get(id)!.engineData.watched)).toContain('status: exited 0');
  core.releaseWait(id,'routine-1','the wait is over');
  await until(()=>{h.accept();return core.get(id)!.report.text!.includes('status: exited 0');},{what:'the late end',timeout:20_000});
  await until(()=>core.get(id)!.engineData.watched===undefined,{what:'the taken end to leave the record'});
 },30_000);

 it('stopped while its command runs: the record no longer watches it',async()=>{
  let core!:WorkerCore;
  const h=await setup(600_000,options=>core=new WorkerCore(options));
  const id=h.manager.list()[0]!.id;
  const a=await h.background('a');
  h.end('waiting');
  expect(core.get(id)!.engineData.watched).toMatchObject({running:[expect.stringContaining('a.go')]});
  await h.stop();
  await until(()=>!alive(a.pid),{what:'the command to end'});
  expect(core.get(id)!.engineData.watched).toBeUndefined();
 },30_000);
});

describe("the pane's rows of an Antigravity worker", () => {
 it('has one row while the run is held for its command, and none once it reported: the command went with the run',async()=>{
  const h=await setup();
  const id=h.manager.list()[0]!.id;
  const waits=new BotWaits({records:[],members:[{subagents:{get:()=>undefined,waitOutputOf:()=>undefined,satelliteOf:()=>undefined}}],
   subagentRowBook:{subagentRows:()=>[{id,title:'build',status:h.state()==='running'?'running':'completed',startedAt:0}]}} as unknown as WaitsHost);
  const a=await h.background('a');
  h.end('still building');
  expect((await waits.rows(true)).map(row=>row.id)).toEqual([id]);
  await h.stop();
  await until(()=>!alive(a.pid),{what:'the command to end'});
  await until(()=>h.state()!=='running',{what:'the run to end'});
  expect(await waits.rows(true)).toEqual([]);
 },30_000);
});
