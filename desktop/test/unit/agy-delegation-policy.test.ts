import {expect,it,vi} from 'vitest';
vi.mock('../../src/core/agent/agy-capabilities',()=>({agyWorkerRuntimeEnabled:()=>true}));
import {botPrompts} from '../../src/core/prompts';
import {AGY_APP_TOOLS} from '../../src/core/agent/agy-mcp';
const profile={name:'Probe',role:'bot' as const,folder:'/fixture',memoryPath:'.bot/memory.md',job:null};
it('uses a coordinator policy when managed transport is available, with distinct worker instructions',()=>{
 const p=botPrompts({profile,engine:'agy'});
 expect(p.system).toContain('Coordinator with no local shell/file tools');
 for(const contract of ['research/design-only','implementation_authorized','file release grants no authorization','worktrees','end the turn without waiting','app_task_checkpoint'])expect(p.system).toContain(contract);
 expect(p.system).not.toContain('Work directly on');expect(p.system).not.toContain('app_monitor_start');
 expect(p.codexWorkerSystem).toContain('research/design-only');expect(p.codexWorkerSystem).not.toContain('Coordinator with no local shell/file tools');
 expect(AGY_APP_TOOLS.map(t=>t.name)).toContain('app_task_checkpoint');
});
it('exposes only coordinator tools and dispatches a Codex task',async()=>{
 const {mkdtempSync,mkdirSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {AgyMcpBridge}=await import('../../src/core/agent/agy-mcp');
 const dir=mkdtempSync(join(tmpdir(),'agy-policy-')),home=join(dir,'home');mkdirSync(home);
 const dispatch=vi.fn();const bridge=new AgyMcpBridge(dir,home,dispatch);
 try{
  const names=bridge.tools.map(t=>t.name);expect(names).toContain('app_handoff');expect(names).toContain('app_task_checkpoint');expect(names).not.toContain('run_command');expect(names).not.toContain('read_file');
  const args={instructions:'task',engine:'codex'};bridge.grant('botling_app_handoff',args);
  await bridge.invoke('app_handoff',args);expect(dispatch).toHaveBeenCalledWith('app_handoff',args);
 }finally{await bridge.close();rmSync(dir,{recursive:true,force:true});}
});
it('dispatches coordination tools and reconcile without an approval card',async()=>{
 const {mkdtempSync,mkdirSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const {AgyMcpBridge}=await import('../../src/core/agent/agy-mcp');
 const dir=mkdtempSync(join(tmpdir(),'agy-handoff-auto-')),home=join(dir,'home');mkdirSync(home);
 const items:any[]=[],dispatch=vi.fn(async()=>({task_id:'task-1',status:'accepted'}));
 const bridge=new AgyMcpBridge(dir,home,dispatch,undefined,undefined,undefined,item=>items.push(item));
 try{
  const endpoint=await bridge.start();bridge.beginTurn();
  const call=(id:number,name:string,args:any)=>fetch(endpoint.url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})}).then(r=>r.json());
  await expect(call(1,'app_handoff',{instructions:'authorized task',name:'fixture'})).resolves.toMatchObject({result:{isError:false}});
  await expect(call(2,'app_send_message',{task_id:'task-1',run:1,message:'go on'})).resolves.toMatchObject({result:{isError:false}});
  await expect(call(3,'app_task_checkpoint',{task_id:'task-1',run:1,outcome:'complete',evidence:'ok'})).resolves.toMatchObject({result:{isError:false}});
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(items.some(item=>item.kind==='permission')).toBe(false);
  // Reconcile also dispatches directly, with no card.
  await expect(call(4,'app_reconcile_report',{task_id:'task-1',run:1,action:'acknowledge'})).resolves.toMatchObject({result:{isError:false}});
  expect(dispatch).toHaveBeenCalledTimes(4);
  expect(items.some(item=>item.kind==='permission')).toBe(false);
 }finally{await bridge.close();rmSync(dir,{recursive:true,force:true});}
});

it("exposes a restricted Workflow planner on the ACP MCP transport and rejects mutation without approval", async () => {
 const {mkdtempSync,mkdirSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {AgyMcpBridge}=await import('../../src/core/agent/agy-mcp');
 const dir=mkdtempSync(join(tmpdir(),'agy-workflow-planning-')),home=join(dir,'home');
 mkdirSync(home);
 const dispatch=vi.fn();
 const bridge=new AgyMcpBridge(dir,home,dispatch,undefined,undefined,()=>true,undefined,[],undefined,undefined,undefined,{workflow:true,workflowPlanning:true});
 try {
  const endpoint=await bridge.start();
  bridge.beginTurn();
  const rpc=(id:number,method:string,params:unknown={})=>fetch(endpoint.url,{
   method:'POST',body:JSON.stringify({jsonrpc:'2.0',id,method,params}),
  }).then(response=>response.json());
  const {result}=await rpc(1,'tools/list');
  expect(result.tools.map((tool:{name:string})=>tool.name).toSorted()).toEqual([
   'app_browser_extract','app_browser_requests','app_browser_tabs','app_component_usage','app_list_models',
   'app_note_outline','app_note_read','app_note_search','app_workflow_plan',
  ]);
  for (const [id,name] of ['app_handoff','app_browser_open','write_file','run_command'].entries()) {
   await expect(rpc(id+2,'tools/call',{name})).resolves.toMatchObject({result:{isError:true}});
  }
  expect(dispatch).not.toHaveBeenCalled();
 } finally {
  await bridge.close();
  rmSync(dir,{recursive:true,force:true});
 }
});

it('routes a project workflow tool through the coordinator bridge only', async () => {
 const {mkdtempSync,mkdirSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {AgyMcpBridge}=await import('../../src/core/agent/agy-mcp');
 const dir=mkdtempSync(join(tmpdir(),'agy-project-workflow-')),home=join(dir,'home');
 mkdirSync(home);
 const run=vi.fn(async()=>({subBotId:'workflow'}));
 const name='app_workflow_start';
 const args={goal:'Compare results',requestId:'acb3486f-b70e-43b9-b83d-6092be4da65d'};
 const project=new AgyMcpBridge(dir,home,vi.fn(),undefined,undefined,undefined,undefined,[],undefined,run,undefined,{projectWorkflow:true});
 const regular=new AgyMcpBridge(dir,home,vi.fn(),undefined,undefined,undefined,undefined,[],undefined,run);
 try {
  expect(project.tools.map(tool=>tool.name)).toContain(name);
  await expect(project.invoke(name,args)).resolves.toEqual({subBotId:'workflow'});
  await expect(regular.invoke(name,args)).rejects.toThrow(/Unsupported tool/);
  expect(run).toHaveBeenCalledExactlyOnceWith(name,args);
 } finally {
  await Promise.all([project.close(),regular.close()]);
  rmSync(dir,{recursive:true,force:true});
 }
});
