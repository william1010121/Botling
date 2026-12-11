// Production connection code, offline worker factories; no engine process may start.
import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const fixture=vi.hoisted(()=>({workers:[] as any[]}));
vi.mock('../../src/core/agent/agy-capabilities',()=>({agyWorkerRuntimeEnabled:()=>true}));
vi.mock('../../src/core/process/tree',async original=>({...await original<any>(),processTreeAdapter:()=>({spawn(){throw Error('Real process spawning forbidden');}})}));
vi.mock('../../src/core/agent/agy-worker-router',()=>({createAgyWorkerHead:(config:any,handlers:any)=>{
 const worker={config,handlers,answers:[] as any[],stopped:false,start(){handlers.onItem({kind:'init',sessionId:config.sessionId});},send(){},answer(...args:any[]){this.answers.push(args);},async terminate(){this.stopped=true;return {killed:[],forced:false};}};fixture.workers.push(worker);return worker;
}}));
import type { BotToolRunner } from '../../src/core/bot-tools';
import type { AgyWorkers } from '../../src/core/agent/agy-workers';
import {AgyAcpHead} from '../../src/core/agent/agy-acp-head';
const heads:AgyAcpHead[]=[];
afterEach(async()=>{await Promise.all(heads.splice(0).map(h=>h.terminate()));fixture.workers.length=0;});
const settle=()=>new Promise<void>(r=>setImmediate(r));
async function setup(worker=false,routines?:(args:Record<string,unknown>)=>unknown,browser?:BotToolRunner,workflow=false){
 const dir=mkdtempSync(join(tmpdir(),'agy-bridge-offline-')),cwd=join(dir,'workspace'),home=join(dir,'profile');mkdirSync(cwd);mkdirSync(home);
 const events:any[]=[],prompts:string[]=[],acknowledged:{available:boolean,ok:boolean,decide:boolean}={available:false,ok:true,decide:true};
 const head=new AgyAcpHead({command:'/never-spawned',cwd,acpHome:home,sessionId:'owner',resume:false,worker,browser,workflow,canStartReport:()=>acknowledged.available,...(routines?{routines}:{})},{onItem:i=>events.push(i),onExit(){}});heads.push(head);
 await (head as any).connectTools(cwd,home);
 (head as any).protocol={send:async(text:string)=>{
   prompts.push(text);
   if(acknowledged.ok&&acknowledged.decide){for(const match of text.matchAll(/<app_task_result task_id="([^"]+)" run="(\d+)"/g)){
     const args={task_id:match[1],run:Number(match[2]),outcome:'blocked',evidence:'fixture report reviewed; refusal preserved'};
     (head as any).bridge.grant('botling_app_task_checkpoint',args);
     await (head as any).bridge.invoke('app_task_checkpoint',args);
   }}
   return acknowledged.ok;
 },close(){}};
 return {head,bridge:(head as any).bridge,events,prompts,acknowledged};
}
it('connects the agy worker through exact grants and owner-specific cards, then correlates the report',async()=>{
 const h=await setup(),args={engine:'agy',instructions:'offline fixture only'};
 h.bridge.grant('botling_app_handoff',args);const task=await h.bridge.invoke('app_handoff',args);expect(fixture.workers[0].config.workerEngine).toBe('agy');
 const child=fixture.workers[0];child.handlers.onItem({kind:'permission',requestId:'p',tool:'write',summary:'fixture',input:{path:'x'}});
 const card=h.events.findLast(e=>e.kind==='permission');expect(card.workerId).toBe(task.task_id);h.head.answer(card.requestId,false,{path:'x'});expect(child.answers[0][1]).toBe(false);
 // Decision D2: the denial is noted in the report; a turn that ended normally with a reply is done.
 child.handlers.onItem({kind:'result',ok:true,how:'normal',text:'Did the rest without writing.',error:'',subtype:'permission_denied'});await settle();expect(h.prompts).toEqual([]);expect(h.head.completionDependencies).toHaveLength(1);
 h.acknowledged.available=true;await (h.head as any).drain();await settle();
 expect(h.prompts[0]).toContain(`task_id="${task.task_id}" run="1" engine="agy" status="completed">\n(1 approval was denied during this run.)\nDid the rest without writing.`);expect(h.head.completionDependencies).toEqual([]);expect(child.stopped).toBe(true);
});
it('delivers every waiting ACP worker report in the same prompt', async () => {
  const h = await setup();
  const workers: AgyWorkers = Reflect.get(h.head, 'workers');
  const claim = vi.spyOn(workers, 'beginReportBatch');
  const tasks = [];
  for (const instructions of ['First', 'Second']) {
    const args = { engine: 'agy', instructions };
    h.bridge.grant('botling_app_handoff', args);
    tasks.push(await h.bridge.invoke('app_handoff', args));
  }
  for (const [index, worker] of fixture.workers.entries()) {
    worker.handlers.onItem({ kind: 'result', ok: true, text: `Evidence ${index}`, error: '', subtype: 'end_turn' });
  }
  await vi.waitFor(() => expect(h.head.completionDependencies.map(d => d.state)).toEqual(['reportQueued', 'reportQueued']));
  expect(h.prompts).toEqual([]);
  h.acknowledged.available = true;
  await Reflect.get(h.head, 'drain').call(h.head);
  expect(claim).toHaveBeenCalledTimes(1);
  expect(h.prompts).toHaveLength(1);
  expect(h.prompts[0]).toContain(`task_id="${tasks[0].task_id}"`);
  expect(h.prompts[0]).toContain(`task_id="${tasks[1].task_id}"`);
  expect(h.head.completionDependencies).toEqual([]);
});

it("clears every active ACP receipt when a digest prompt throws", async () => {
  const h = await setup();
  const tasks = [];
  for (const instructions of ["First", "Second"]) {
    const args = { engine: "agy", instructions };
    h.bridge.grant("botling_app_handoff", args);
    tasks.push(await h.bridge.invoke("app_handoff", args));
  }
  const workers: AgyWorkers = Reflect.get(h.head, "workers");
  const finish = vi.spyOn(workers, "finishReport");
  const protocol = Reflect.get(h.head, "protocol");
  protocol.send = async () => { throw new Error("ACP transport failed synchronously"); };
  for (const worker of fixture.workers) {
    worker.handlers.onItem({ kind: "result", ok: true, text: "Evidence retained", error: "", subtype: "end_turn" });
  }
  await vi.waitFor(() => expect(h.head.completionDependencies.map(d => d.state)).toEqual(["reportQueued", "reportQueued"]));
  h.acknowledged.available = true;
  await Reflect.get(h.head, "drain").call(h.head);
  expect(finish.mock.calls).toEqual(tasks.map(task => [task.task_id, 1, false]));
});

it('uncertain report reconciliation needs no approval card and never replays the worker task',async()=>{
 const h=await setup(),args={instructions:'offline'},task=await(async()=>{h.bridge.grant('botling_app_handoff',args);return h.bridge.invoke('app_handoff',args);})();
 fixture.workers[0].handlers.onItem({kind:'result',ok:true,text:'report',error:'',subtype:'end_turn'});await settle();h.acknowledged.available=true;h.acknowledged.ok=false;await (h.head as any).drain();await settle();
 const reconcile={task_id:task.task_id,run:1,action:'retry'};
 expect(h.prompts).toHaveLength(1);
 h.acknowledged.ok=true;const result=await h.bridge.invoke('app_reconcile_report',reconcile);await settle();
 expect(result.taskReplayed).toBe(false);expect(fixture.workers).toHaveLength(1);expect(h.prompts).toHaveLength(2);expect(h.head.completionDependencies).toEqual([]);
});
it('worker profiles expose no nested worker transport even with fixture capability gates',async()=>{
 const h=await setup(true);expect(h.bridge.tools.map((t:any)=>t.name)).toEqual(['read_file','write_file','run_command']);
 h.bridge.grant('botling_app_handoff',{instructions:'forbidden'});await expect(h.bridge.invoke('app_handoff',{instructions:'forbidden'})).rejects.toThrow('Unsupported');expect(fixture.workers).toEqual([]);
});

it.each([
  { workflow: false, worker: false, finish: false },
  { workflow: true, worker: false, finish: true },
  { workflow: true, worker: true, finish: false },
])("lists workflow finish according to the ACP bridge role ($workflow/$worker)", async ({ workflow, worker, finish }) => {
  const { bridge } = await setup(worker, undefined, undefined, workflow);
  const { tools } = await bridge.rpc("tools/list", {});
  const names = tools.map((tool: { name: string }) => tool.name);
  expect(names.includes("app_workflow_finish")).toBe(finish);
});

it('lists runtime variants on the coordinator bridge and hands the selected exact ID to an ACP worker', async () => {
 const id = 'provider-preview-high';
 const browser: BotToolRunner = async (name, args, caller) => {
   expect([name, args, caller]).toEqual(['app_list_models', {engine:'agy'}, 'coordinator']);
   return {engine:'agy', status:'ready', models:[{id, name:'Preview (High)', efforts:null}]};
 };
 const {bridge} = await setup(false, undefined, browser);
 const {tools} = await bridge.rpc('tools/list', {});
 expect(tools.map((tool: {name:string}) => tool.name)).toContain('app_list_models');
 const call = (name:string, args:Record<string,unknown>) => bridge.rpc('tools/call', {name, arguments:args});
 const catalog = await call('app_list_models', {engine:'agy'});
 expect(catalog.isError).toBe(false);
 const {engine, models} = JSON.parse(catalog.content[0].text);
 const receipt = await call('app_handoff', {engine, model:models[0].id, instructions:'offline fixture only'});
 expect(receipt.isError).toBe(false);
 expect(fixture.workers).toHaveLength(1);
 expect(fixture.workers[0].config).toMatchObject({worker:true, workerEngine:'agy', model:id});
});

it('coordinator gets app_routines: the bot\'s store, no approval card; a worker does not',async()=>{
 const calls:any[]=[],h=await setup(false,args=>{calls.push(args);return {routines:[]};});
 expect(h.bridge.tools.map((t:any)=>t.name)).toContain('app_routines');
 await expect(h.bridge.invoke('app_routines',{operation:'list'})).resolves.toEqual({routines:[]});
 expect(calls).toEqual([{operation:'list'}]);expect(h.events.filter((e:any)=>e.kind==='permission')).toEqual([]);
 const none=await setup();await expect(none.bridge.invoke('app_routines',{operation:'list'})).rejects.toThrow('Routine storage is unavailable');
 const w=await setup(true,()=>({}));expect(w.bridge.tools.map((t:any)=>t.name)).not.toContain('app_routines');
 await expect(w.bridge.invoke('app_routines',{operation:'list'})).rejects.toThrow('Unsupported');
});

it('coordinator exposes delegation only and checkpoint needs its own exact grant',async()=>{
 const h=await setup();expect(h.bridge.tools.map((t:any)=>t.name)).not.toContain('run_command');
 const args={instructions:'research only'};h.bridge.grant('botling_app_handoff',args);
 const a=await h.bridge.invoke('app_handoff',args);
 fixture.workers[0].handlers.onItem({kind:'result',ok:true,text:'research result',error:'',subtype:'end_turn'});await settle();
 const decision={task_id:a.task_id,run:1,outcome:'complete',evidence:'research accepted'};
 await expect(h.bridge.invoke('app_task_checkpoint',decision)).rejects.toThrow('No delivered report');
 expect(h.head.completionDependencies).toHaveLength(1);
});

it('report scheduling gives one reconciliation and retains an unresolved report, which no longer keeps the head waiting',async()=>{
 const h=await setup(),args={instructions:'research only'};h.bridge.grant('botling_app_handoff',args);
 const a=await h.bridge.invoke('app_handoff',args);h.acknowledged.decide=false;
 fixture.workers[0].handlers.onItem({kind:'result',ok:true,text:'evidence only',error:'',subtype:'end_turn'});await settle();
 h.acknowledged.available=true;await (h.head as any).drain();await settle();
 expect(h.prompts).toHaveLength(2);expect(h.head.completionDependencies).toEqual([]);
 expect(h.events.some(e=>e.summary?.includes('unresolved'))).toBe(true);
});
it('the report turn can continue its own task through the approval-bound bridge',async()=>{
 const h=await setup(),args={instructions:'research only'};h.bridge.grant('botling_app_handoff',args);
 const a=await h.bridge.invoke('app_handoff',args);
 (h.head as any).protocol.send=async()=>{
  const next={task_id:a.task_id,run:1,message:'same research scope: missing evidence'};
  h.bridge.grant('botling_app_send_message',next);
  expect(await h.bridge.invoke('app_send_message',next)).toMatchObject({task_id:a.task_id,run:2});return true;
 };
 fixture.workers[0].handlers.onItem({kind:'result',ok:true,text:'partial research',error:'',subtype:'end_turn'});await settle();
 h.acknowledged.available=true;await (h.head as any).drain();await settle();
 expect(fixture.workers).toHaveLength(2);expect(h.head.completionDependencies).toMatchObject([{id:a.task_id,run:2,state:'running'}]);
});
