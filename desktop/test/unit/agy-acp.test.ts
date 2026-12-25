import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgyMcpBridge} from '../../src/core/agent/agy-mcp';
import {afterEach,describe,expect,it,vi} from 'vitest';
const gate=vi.hoisted(()=>({workers:true}));
vi.mock('../../src/core/agent/agy-capabilities',()=>({agyWorkerRuntimeEnabled:()=>gate.workers}));
import {AgyAcpProtocol} from '../../src/core/agent/agy-acp-protocol';
import {AgyAcpHead, AGY_REPLY_REMINDER} from '../../src/core/agent/agy-acp-head';
import {AGY_CONVERSATION_GONE, isAgyConversationGone, ACP_TOOLS} from '../../src/core/agent/agy-acp-wire';
import {verifyAcpRuntime} from '../../src/core/agent/agy-acp-verify';
import {botPrompts} from '../../src/core/prompts';
import {mainProfile} from '../../src/core/store/workspace';
import {desktop,fakeCli,fakeCodex,tempDir,until} from '../helpers';
import {MAIN} from '../core-harness';
import {Core} from '../../src/core/server';
import {coreProcessOptions} from '../../src/core/core-process';
import {readHeads} from '../../src/core/heads';
import {reportTag} from '../../src/core/worker-core/report';
const clients:AgyAcpProtocol[]=[];
afterEach(()=>{gate.workers=true;clients.splice(0).forEach(c=>c.close());});
const tick=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};
function harness(resume=false, full=false, localToolEvents=false, worker=false){
 const frames:any[]=[],items:any[]=[],errors:Error[]=[];
 const client=new AgyAcpProtocol({command:'never-launched',cwd:'/owned',sessionId:'old',resume,bypassPermissions:full,worker},m=>frames.push(m),i=>items.push(i),e=>errors.push(e),{localToolEvents});clients.push(client);
 const reply=(result:any)=>client.receive({jsonrpc:'2.0',id:frames.findLast(f=>f.method&&f.id).id,result});
 const policy=()=>reply({configOptions:[{id:'mode',currentValue:full?'yolo':'default'}]});
 const init=async()=>{reply({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'},agentCapabilities:{loadSession:true}});await tick();reply({sessionId:resume?'old':'new'});await tick();policy();await tick();policy();await tick();};
 return {client,frames,items,errors,reply,policy,init};
}
it('never submits task before policy ACK; yolo fails closed',async()=>{
 const h=harness(),done=h.client.send('task','u');expect(h.frames.map(f=>f.method)).toEqual(['initialize']);
 h.reply({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'}});await tick();
 expect(h.frames.at(-1).params._meta.antigravity.enabledTools).toEqual(ACP_TOOLS);
 h.reply({sessionId:'new'});await tick();h.reply({configOptions:[{id:'mode',currentValue:'yolo'}]});await done;
 expect(h.errors).toHaveLength(1);expect(h.frames.some(f=>f.method==='session/prompt')).toBe(false);expect(h.items.some(i=>i.kind==='init')).toBe(false);
});
it('premature success fails the state machine without sending task',async()=>{
 const h=harness(),done=h.client.send('task','u');h.client.receive({jsonrpc:'2.0',id:999,result:{stopReason:'end_turn'}});await done;
 expect(h.errors).toHaveLength(1);expect(h.frames.some(f=>f.method==='session/prompt')).toBe(false);
});
it('failed resume does not create replacement conversation or expose auth error details',async()=>{
 const h=harness(true),done=h.client.send('task','u');h.reply({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'},agentCapabilities:{loadSession:true}});await tick();
 expect(h.frames.at(-1)).toMatchObject({method:'session/load',params:{sessionId:'old'}});
 h.client.receive({jsonrpc:'2.0',id:h.frames.at(-1).id,error:{code:-32000,message:'secret-code'}});await done;
 expect(h.errors[0]?.message).not.toContain('secret');expect(h.frames.some(f=>f.method==='session/new')).toBe(false);
});
it('session/load distinguishes a missing conversation (-32002) from a sign-in failure (-32000)',async()=>{
 const load=async(code:number,resume=true)=>{const h=harness(resume),done=h.client.send('task','u');h.reply({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'},agentCapabilities:{loadSession:true}});await tick();
  h.client.receive({jsonrpc:'2.0',id:h.frames.at(-1).id,error:{code,message:'Session not found in the current GEMINI_HOME',data:{geminiHome:'/secret/home'}}});await done;return h.errors[0]?.message??'';};
 const gone=await load(-32002);expect(gone).toBe(AGY_CONVERSATION_GONE);expect(isAgyConversationGone(gone)).toBe(true);expect(gone).not.toContain('secret');
 expect(isAgyConversationGone(await load(-32000))).toBe(false);
});
it('streams tools/text, holds approval, rejects once and cancels pending cards',async()=>{
 const h=harness(),done=h.client.send('task','u');await h.init();h.policy();await tick();expect(h.frames.at(-1).method).toBe('session/prompt');const prompt=h.frames.at(-1).id;
 const update=(u:any)=>h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:u}});
 update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'hello'}});
 update({sessionUpdate:'tool_call',toolCallId:'t',title:'write',kind:'edit',rawInput:{path:'a'},status:'pending'});
 const ask=(id:number,allow='allow')=>h.client.receive({jsonrpc:'2.0',method:'session/request_permission',id,params:{sessionId:'new',toolCall:{toolCallId:'t',title:'write',rawInput:{path:'a'}},options:[{kind:'allow_once',optionId:allow},{kind:'reject_once',optionId:'deny'},{kind:'allow_always',optionId:'always'}]}});
 ask(100);expect(h.frames.some(f=>f.id===100)).toBe(false);h.client.answer('acp:100',false);expect(h.frames.at(-1).result.outcome.optionId).toBe('deny');
 ask(101);h.client.interrupt();expect(h.frames.at(-1).result.outcome.outcome).toBe('cancelled');h.client.answer('acp:101',true);expect(h.frames.some(f=>f.result?.outcome?.optionId==='allow')).toBe(false);
 ask(102,'trust');expect(h.frames.at(-1).result.outcome.outcome).toBe('cancelled');
 update({sessionUpdate:'tool_call_update',toolCallId:'t',status:'failed',rawOutput:'refused'});
 h.client.receive({jsonrpc:'2.0',id:prompt,result:{stopReason:'cancelled'}});await done;
 expect(h.items).toContainEqual({kind:'delta',text:'hello'});expect(h.items.some(i=>i.kind==='toolResult'&&i.failed)).toBe(true);expect(h.items.at(-1)).toMatchObject({kind:'result',ok:false,subtype:'permission_denied'});
});
it('close during handshake prevents later task submission',async()=>{
 const h=harness(),done=h.client.send('task','u');h.client.close();await done;expect(h.frames.map(f=>f.method)).toEqual(['initialize']);
});
it('never accepts legacy executable or native delegation inventory',()=>{
 expect(()=>verifyAcpRuntime('agy')).toThrow('Verified ACP');expect(ACP_TOOLS).not.toContain('invoke_subagent');expect(ACP_TOOLS).not.toContain('run_workflow');
});

it('interrupt while awaiting startup acknowledgements cannot release a queued task',async()=>{
 const h=harness(),done=h.client.send('task','u');h.client.interrupt();await h.init();h.policy();await done;
 expect(h.frames.some(f=>f.method==='session/prompt')).toBe(false);
});

it('worker reports wait for the Bot scheduler and cannot consume a queued user turn',async()=>{
 vi.useFakeTimers();let available=false;const sent:string[]=[],events:any[]=[];
 const head=new AgyAcpHead({command:'never-spawned',cwd:'/owned',sessionId:'s',resume:false,canStartReport:()=>available},{onItem:i=>events.push(i),onExit(){}});
 const report={id:'task',run:1,engine:'agy' as const,status:'done' as const,text:'worker report'};
 (head as any).workers={list:()=>[],beginReportBatch:()=>[report],finishReport(){},running:[],completionDependencies:[],hostedLive:[],async close(){}};
 (head as any).protocol={send:async(text:string)=>{sent.push(text);return true;},close(){}};
 (head as any).queue.push({text:'worker report',uuid:'r',images:[],taskId:'task',taskRun:1});
 try{
  await (head as any).drain();expect(sent).toEqual([]);
  head.send('user message','u');await tick();expect(sent).toEqual([`${AGY_REPLY_REMINDER}\n\nuser message`]);
  available=true;await vi.advanceTimersByTimeAsync(100);expect(sent).toEqual([`${AGY_REPLY_REMINDER}\n\nuser message`,reportTag(report,'checkpoint')]);
  expect(events.filter(i=>i.kind==='backgroundTurn')).toEqual([{kind:'backgroundTurn',taskId:'task',run:1}]);
 }finally{await head.terminate();vi.useRealTimers();}
});

it('denial and failed tools survive end_turn instead of reporting success',async()=>{
 const h=harness(),done=h.client.send('write','u');await h.init();h.policy();await tick();const id=h.frames.at(-1).id;
 h.client.receive({jsonrpc:'2.0',id:50,method:'session/request_permission',params:{sessionId:'new',toolCall:{title:'botling_write_file',rawInput:{path:'x'}},options:[{kind:'allow_once',optionId:'allow'},{kind:'reject_once',optionId:'deny'}]}});
 h.client.answer('acp:50',false);
 h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'tool_call_update',toolCallId:'t',status:'failed'}}});
 h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});await done;
 expect(h.items.at(-1)).toMatchObject({kind:'result',ok:false,subtype:'permission_denied'});
});

it('cancel survives end_turn and a subsequent turn starts clean',async()=>{
 const h=harness();let sent=h.client.send('test','one');await h.init();h.policy();await tick();let id=h.frames.at(-1).id;
 h.client.interrupt();h.client.receive({jsonrpc:'2.0',id:400,method:'session/request_permission',params:{sessionId:'new',options:[]}});h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});expect(await sent).toBe(false);expect(h.items.at(-1)).toMatchObject({kind:'result',ok:false,subtype:'cancelled'});
 sent=h.client.send('next','two');await tick();h.policy();await tick();id=h.frames.at(-1).id;
 h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});expect(await sent).toBe(true);
});
// A non-zero exit on the way (`which ... tectonic`, `git status` outside a repo) is ordinary work: a turn that
// ended with end_turn and a reply succeeds, for the main chat ("Antigravity stopped: tool_failed") as for workers.
it('a turn that ended normally with a reply succeeds although a tool failed on the way',async()=>{
 const h=harness(),sent=h.client.send('test','one');await h.init();h.policy();await tick();const id=h.frames.at(-1).id;
 const update=(u:any)=>h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:u}});
 update({sessionUpdate:'tool_call',toolCallId:'which',status:'failed',rawOutput:{exitCode:1,output:'/opt/homebrew/bin/pdflatex'}});
 update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'The PDF is ready.'}});
 h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});expect(await sent).toBe(true);
 expect(h.items.at(-1)).toMatchObject({kind:'result',ok:true,how:'normal',failedTools:1,text:'The PDF is ready.',error:'',subtype:'tool_failed'});
});
it('failed tool with no reply cannot become a successful terminal result',async()=>{
 const h=harness(),sent=h.client.send('test','one');await h.init();h.policy();await tick();const id=h.frames.at(-1).id;
 h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'tool_call',toolCallId:'failed',status:'failed'}}});
 h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'  '}}}});
 h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});expect(await sent).toBe(false);expect(h.items.at(-1)).toMatchObject({ok:false,how:'normal',failedTools:1,subtype:'tool_failed',error:'Antigravity stopped: tool_failed'});
});

// tool_failed means "ended its turn after a failed tool" (a success when it has a reply), so it must
// never stand in for a cancelled turn, an unresolved approval or another stop reason.
it('a failed tool never hides a cancel, an unresolved approval or a non-end_turn stop reason',async()=>{
 const failTool=(h:any)=>{
  h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'tool_call',toolCallId:'failed',status:'failed'}}});
  h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'partial reply'}}}});
 };
 const turn=async()=>{const h=harness(),sent=h.client.send('test','one');await h.init();h.policy();await tick();return {h,sent,id:h.frames.at(-1).id};};
 let t=await turn();failTool(t.h);t.h.client.receive({jsonrpc:'2.0',id:t.id,result:{stopReason:'max_tokens'}});await t.sent;
 expect(t.h.items.at(-1)).toMatchObject({kind:'result',ok:false,how:'error',subtype:'max_tokens'});
 t=await turn();failTool(t.h);t.h.client.interrupt();t.h.client.receive({jsonrpc:'2.0',id:t.id,result:{stopReason:'end_turn'}});await t.sent;
 expect(t.h.items.at(-1)).toMatchObject({kind:'result',ok:false,how:'cancelled',subtype:'cancelled'});
 t=await turn();failTool(t.h);
 t.h.client.receive({jsonrpc:'2.0',id:80,method:'session/request_permission',params:{sessionId:'new',toolCall:{title:'write'},options:[{kind:'allow_once',optionId:'allow'},{kind:'reject_once',optionId:'deny'}]}});
 t.h.client.receive({jsonrpc:'2.0',id:t.id,result:{stopReason:'end_turn'}});await t.sent;
 expect(t.h.items.at(-1)).toMatchObject({kind:'result',ok:false,how:'cancelled',subtype:'cancelled'});
});

// Decision D2: a worker's denied approval is a note in its report (the shared core counts it), so its turn still ended
// normally; the main chat keeps a denied approval as the end of its turn.
it('a denied approval ends a main-chat turn as an error, a worker turn normally',async()=>{
 for(const worker of [false,true]){
  const h=harness(false,false,false,worker),sent=h.client.send('write it','one');await h.init();h.policy();await tick();const id=h.frames.at(-1).id;
  h.client.receive({jsonrpc:'2.0',id:60,method:'session/request_permission',params:{sessionId:'new',toolCall:{title:'write',rawInput:{path:'x'}},options:[{kind:'allow_once',optionId:'allow'},{kind:'reject_once',optionId:'deny'}]}});
  h.client.answer('acp:60',false);
  h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Left the file as it was.'}}}});
  h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});await sent;
  expect(h.items.at(-1),worker?'worker':'main chat').toMatchObject(worker?{how:'normal',subtype:'permission_denied'}:{ok:false,how:'error',subtype:'permission_denied'});
 }
});

// Real Antigravity streams (test/fixtures/worker-streams/agy, recorded from agy_acp_server 1.4.3), replayed by a real
// process (test/fixtures/fake-agy.mjs) into the protocol, set up as the main chat's head (bridge tools on).
describe('recorded Antigravity turns, replayed by fake-agy.mjs',()=>{
 const fixtures=join(__dirname,'..','fixtures');
 async function replayed(scenario:string,during?:(items:any[],client:AgyAcpProtocol)=>Promise<void>){
  const child=spawn(process.execPath,[join(fixtures,'fake-agy.mjs'),join(fixtures,'worker-streams','agy',`${scenario}.jsonl`)],{stdio:['pipe','pipe','ignore']});
  const items:any[]=[],errors:Error[]=[];
  const exit=new Promise<{code:number|null,signal:string|null}>(resolve=>child.once('exit',(code,signal)=>{client.close();resolve({code,signal});}));
  const client:AgyAcpProtocol=new AgyAcpProtocol({command:'fake-agy',cwd:'/WORK',sessionId:'unused',resume:false},m=>{if(child.stdin.writable)child.stdin.write(JSON.stringify(m)+'\n');},
   i=>{items.push(i);if(i.kind==='permission')client.answer(i.requestId,true);},e=>errors.push(e),{localToolEvents:true});clients.push(client);
  createInterface({input:child.stdout}).on('line',line=>client.receive(JSON.parse(line)));
  const sent=client.send('the recorded task','u');
  await during?.(items,client);
  const ok=await sent;client.close();
  return {ok,items,errors,exit:await exit};
 }
 // The head half of the contract's C2: `git status` failed (through the bridge), the reply came, the turn is done.
 it('a failed tool then a reply: the main chat turn is done',async()=>{
  const r=await replayed('failed-tool-then-success');
  expect(r.errors).toEqual([]);expect(r.ok).toBe(true);
  expect(r.items.at(-1)).toMatchObject({kind:'result',ok:true,how:'normal',failedTools:1,subtype:'tool_failed',error:'',text:'DONE — git failed as expected.'});
  expect(r.items.filter(i=>i.kind==='request')).toHaveLength(1);
  expect(r.exit.signal).toBe('SIGTERM');
 });
 it('22 streamed chunks are one reply',async()=>{
  const r=await replayed('chunked-text');
  expect(r.items.filter(i=>i.kind==='delta')).toHaveLength(22);
  expect(r.items.at(-1)).toMatchObject({kind:'result',ok:true,how:'normal',failedTools:0,subtype:'end_turn'});
  expect(r.items.at(-1).text).toMatch(/^A hash table is a foundational data structure[\s\S]*`05B44DD6-73BB`[\s\S]* data access\.$/);
 });
 it('a turn cancelled while its tool runs is cancelled, not done',async()=>{
  const r=await replayed('cancel',async(items,client)=>{await vi.waitFor(()=>expect(items.some(i=>i.kind==='permission')).toBe(true));await new Promise(resolve=>setTimeout(resolve,100));client.interrupt();});
  expect(r.items.at(-1)).toMatchObject({kind:'result',ok:false,how:'cancelled',subtype:'cancelled'});
 });
 it('a process killed mid-turn gives no result',async()=>{
  const r=await replayed('process-exit');
  expect(r.ok).toBeUndefined();expect(r.items.some(i=>i.kind==='result')).toBe(false);expect(r.exit.signal).toBe('SIGKILL');
 });
});

it('worker entrypoint is blocked before any runtime or profile action when the worker gate is closed',()=>{
 gate.workers=false;try{
 const head=new AgyAcpHead({command:'/never-launched',cwd:'/never-created',sessionId:'old',resume:false,worker:true},{onItem(){},onExit(){}});
 expect(()=>head.start()).toThrow('workers are disabled');expect(head.pid).toBe(-1);
 }finally{gate.workers=true;}
});

it('stale report runs never submit a prompt or open a background turn',async()=>{
 const sent:string[]=[],events:any[]=[];
 const head=new AgyAcpHead({command:'never-spawned',cwd:'/owned',sessionId:'s',resume:false},{onItem:i=>events.push(i),onExit(){}});
 (head as any).protocol={send:async(t:string)=>{sent.push(t);return true;},close(){}};
 (head as any).workers={beginReportBatch:()=>[],hostedLive:[],async close(){}};
 (head as any).queue.push({text:'stale report',uuid:'r',images:[],taskId:'task',taskRun:1});
 await (head as any).drain();expect(sent).toEqual([]);expect(events.some(e=>e.kind==='backgroundTurn')).toBe(false);await head.terminate();
});
it('failed worker cleanup still attempts parent and tool cleanup and reports failure',async()=>{
 const cleaned:string[]=[];
 const head=new AgyAcpHead({command:'never-spawned',cwd:'/owned',sessionId:'s',resume:false},{onItem(){},onExit(){}});
 (head as any).workers={async close(){cleaned.push('workers');throw Error('fixture failure');}};
 (head as any).bridge={async close(){cleaned.push('tools');}};
 (head as any).process={async terminate(){cleaned.push('parent');return {killed:[],forced:false};}};
 await expect(head.terminate()).rejects.toThrow('cleanup incomplete');expect(cleaned.sort()).toEqual(['parent','tools','workers']);
});

for (const resume of [false,true]) it(`explicit full permission negotiates yolo on ${resume?'resume':'initialize'} and every turn, active only after ACK`,async()=>{
 const h=harness(resume,true);let sent=h.client.send('task','one');expect(h.client.fullPermissionActive).toBe(false);
 await h.init();expect(h.client.fullPermissionActive).toBe(false);h.policy();await tick();expect(h.client.fullPermissionActive).toBe(true);
 expect(h.frames.filter(f=>f.method==='session/set_config_option').map(f=>f.params.value)).toEqual(['yolo','yolo','yolo']);
 const prompt=h.frames.at(-1).id;h.client.receive({jsonrpc:'2.0',id:prompt,result:{stopReason:'end_turn'}});await sent;expect(h.client.fullPermissionActive).toBe(false);
 sent=h.client.send('next','two');await tick();expect(h.client.fullPermissionActive).toBe(false);h.policy();await tick();expect(h.client.fullPermissionActive).toBe(true);
 h.client.interrupt();expect(h.client.fullPermissionActive).toBe(false);h.client.close();await sent;
});
it('full permission rejection never submits or exposes an active capability',async()=>{
 const h=harness(false,true),done=h.client.send('task','one');
 h.reply({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'}});await tick();h.reply({sessionId:'new'});await tick();
 h.reply({configOptions:[{id:'mode',currentValue:'default'}]});await done;
 expect(h.client.fullPermissionActive).toBe(false);expect(h.errors[0].message).toContain('did not confirm Full permission');expect(h.frames.some(f=>f.method==='session/prompt')).toBe(false);
});
it('runtime mandatory review is not autoanswered in yolo, denial revokes full permission',async()=>{
 const h=harness(false,true),sent=h.client.send('task','one');await h.init();h.policy();await tick();const id=h.frames.at(-1).id;
 h.client.receive({jsonrpc:'2.0',id:78,method:'session/request_permission',params:{sessionId:'new',toolCall:{title:'administrator review',rawInput:{}},options:[{kind:'allow_once',optionId:'allow'},{kind:'reject_once',optionId:'deny'}]}});
 expect(h.client.fullPermissionActive).toBe(false);expect(h.frames.some(f=>f.id===78)).toBe(false);
 h.client.answer('acp:78',false);expect(h.client.fullPermissionActive).toBe(false);
 h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});expect(await sent).toBe(false);
});
it('foreign session updates and unexpected mode changes fail closed in full permission',async()=>{
 for(const params of [{sessionId:'foreign',update:{sessionUpdate:'agent_message_chunk'}},{sessionId:'new',update:{sessionUpdate:'current_mode_update',currentModeId:'default'}}]) {
  const h=harness(false,true),sent=h.client.send('task','one');await h.init();h.policy();await tick();
  h.client.receive({jsonrpc:'2.0',method:'session/update',params});await sent;expect(h.errors).toHaveLength(1);expect(h.client.fullPermissionActive).toBe(false);
 }
});

// Replay the T3 research failure: find returned useful output with exit 1,
// then ACP reported a failed tool before the model attempted another read.
it('ordinary tool failure retains negotiated full permission for recovery tools',async()=>{
 const h=harness(false,true),sent=h.client.send('research and create report','one');
 await h.init();h.policy();await tick();const id=h.frames.at(-1).id;
 h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'tool_call_update',toolCallId:'find',status:'failed',rawOutput:{exitCode:1,output:'/fixture/t3'}}}});
 expect(h.client.fullPermissionActive).toBe(true);
 const dir=mkdtempSync(join(tmpdir(),'agy-recovery-'));
 const bridge=new AgyMcpBridge(dir,dir,undefined,undefined,undefined,()=>h.client.fullPermissionActive);
 try {
  writeFileSync(join(dir,'source.txt'),'research evidence');bridge.beginTurn();
  await expect(bridge.invoke('read_file',{path:'source.txt'})).resolves.toBe('research evidence');
  await expect(bridge.invoke('write_file',{path:'report.json',content:'{}'})).resolves.toBe('File written.');
 } finally {await bridge.close();rmSync(dir,{recursive:true,force:true});}
 h.client.receive({jsonrpc:'2.0',id:79,method:'session/request_permission',params:{sessionId:'new',toolCall:{title:'administrator review'},options:[{kind:'allow_once',optionId:'allow'},{kind:'reject_once',optionId:'deny'}]}});
 expect(h.client.fullPermissionActive).toBe(false);
 h.client.answer('acp:79',false);expect(h.client.fullPermissionActive).toBe(false);
 h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});expect(await sent).toBe(false);
 expect(h.items.at(-1)).toMatchObject({subtype:'permission_denied'});
});

it('unsupported approval after a failed tool still revokes full permission',async()=>{
 const h=harness(false,true),sent=h.client.send('task','one');await h.init();h.policy();await tick();const id=h.frames.at(-1).id;
 h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:{sessionUpdate:'tool_call',toolCallId:'bad',status:'failed'}}});
 h.client.receive({jsonrpc:'2.0',id:80,method:'session/request_permission',params:{sessionId:'new',options:[]}});
 expect(h.client.fullPermissionActive).toBe(false);
 h.client.receive({jsonrpc:'2.0',id,result:{stopReason:'end_turn'}});await sent;
 expect(h.items.at(-1)).toMatchObject({ok:false,subtype:'permission_denied'});
});

it('uses bridge-owned execution cards instead of stale ACP command results',async()=>{
 gate.workers=false;
 const h=harness(false,true,true),sent=h.client.send('task','one');await h.init();h.policy();await tick();const prompt=h.frames.at(-1).id;
 const root=mkdtempSync(join(tmpdir(),'agy-result-cards-'));
 const head=new AgyAcpHead({command:join(root,'unused-acp'),cwd:root,sessionId:'new',resume:false},{onItem:i=>h.items.push(i),onExit(){}});
 (head as any).protocol=h.client;
 try {
  const [endpoint]=await (head as any).connectTools(root,root);(head as any).bridge.beginTurn();
  const update=(u:any)=>h.client.receive({jsonrpc:'2.0',method:'session/update',params:{sessionId:'new',update:u}});
  const call=async(name:string,args:any)=>{const r=await fetch(endpoint.url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});return (await r.json() as any).result;};
  for(const [id,command] of [['provider-command-1',"printf 'first-ok'"],['provider-command-2',"printf 'second-ok'"]]){
   update({sessionUpdate:'tool_call',toolCallId:id,title:'botling_run_command',rawInput:{arguments:{command},command},status:'pending'});
   expect((await call('run_command',{command})).isError).toBe(false);
   // Persisted cards repeat another tool's error, while runtime commands are DONE.
   update({sessionUpdate:'tool_call_update',toolCallId:id,status:'failed',rawOutput:'Error in MCP tool execution: Path required.'});
  }
  await call('write_file',{content:'no destination'});
  const uses=h.items.filter(i=>i.kind==='toolUse'),results=h.items.filter(i=>i.kind==='toolResult');
  expect(uses.map(i=>i.title)).toEqual(['botling_run_command','botling_run_command','botling_write_file']);
  expect(new Set(uses.map(i=>i.id)).size).toBe(3);
  expect(results.map(i=>({id:i.id,failed:i.failed,output:i.output}))).toEqual([
   {id:uses[0].id,failed:false,output:JSON.stringify({exitCode:0,output:'first-ok'})},
   {id:uses[1].id,failed:false,output:JSON.stringify({exitCode:0,output:'second-ok'})},
   {id:uses[2].id,failed:true,output:'Path required.'},
  ]);
  // Mirrored errors cannot change the authoritative command cards; a genuine
  // missing path and ACP's conservative failed-turn result are still retained.
  expect(h.client.fullPermissionActive).toBe(true);
  h.client.receive({jsonrpc:'2.0',id:prompt,result:{stopReason:'end_turn'}});expect(await sent).toBe(false);
  expect(h.items.at(-1)).toMatchObject({kind:'result',subtype:'tool_failed'});
 }finally{await head.terminate();await sent;rmSync(root,{recursive:true,force:true});}
});

describe('agy per-turn reply reminder',()=>{
 const turn=async(config:any,text:string)=>{
  const sent:string[]=[],items:any[]=[];
  const head=new AgyAcpHead({command:'never-spawned',cwd:'/owned',sessionId:'s',resume:false,...config},{onItem:i=>items.push(i),onExit(){}});
  (head as any).protocol={send:async(t:string)=>{sent.push(t);return true;},close(){}};
  head.send(text,'u');await tick();await head.terminate();return {sent,items};
 };
 it('starts every main-head turn with the reminder, one time, and leaves the rest untouched',async()=>{
  const {sent,items}=await turn({},'hello there');
  expect(sent).toEqual([`${AGY_REPLY_REMINDER}\n\nhello there`]);
  expect(AGY_REPLY_REMINDER.startsWith('(Reply rule: lead with the answer in natural Markdown')).toBe(true);
  expect(JSON.stringify(items)).not.toContain('Reply rule');
 });
 it('does not touch agy worker turns',async()=>{
  expect((await turn({worker:true},'do the task')).sent).toEqual(['do the task']);
 });
 it('is not part of the system prompt or notes of Claude/Codex',()=>{
  const profile=mainProfile(tempDir('agy-reminder'));
  for(const engine of ['claude','codex'] as const){
   const composed=JSON.stringify(botPrompts({profile,engine,heads:readHeads({engines:['claude','codex']},engine)}));
   expect(composed.length,engine).toBeGreaterThan(1_000);
   expect(composed,engine).not.toContain('Reply rule:');
  }
 });
 it.each(['claude','codex'] as const)('is not in the turn text the %s CLI receives',async engine=>{
  const dir=tempDir('agy-reminder-wire'),wires={claude:join(dir,'claude.jsonl'),codex:join(dir,'codex.jsonl')},wire=wires[engine];
  vi.stubEnv('FAKE_CLAUDE_INPUT',wires.claude);vi.stubEnv('FAKE_CODEX_INPUT',wires.codex);
  const core=new Core({...coreProcessOptions({dataDir:join(dir,'data'),outDir:join(desktop,'out'),node:null,app:null,sealer:null,
   env:{BOTLING_AGENT:'fake',BOTLING_FAKE_CLI:fakeCli,BOTLING_FAKE_CODEX:fakeCodex,BOTLING_AGY_ACP_PATH:'',BOTLING_BUILTIN_PLUGINS:join(dir,'no-plugins'),BOTLING_ROUTINE_TICK_MS:'0',BOTLING_QUIT_TIDY_MS:'0'},
   emit(){},log(){}}),plugins:null});
  // The fake appends a line per message it reads; one not yet ended by "\n" is left for the next read.
  const received=():string[]=>{try{const all=readFileSync(wire,'utf8');return all.slice(0,all.lastIndexOf('\n')+1).split('\n').filter(Boolean).map(line=>String(JSON.parse(line).text));}catch{return [];}};
  try{
   await core.handle({type:'heads.set',botId:MAIN,engines:[engine]},new AbortController().signal);
   await core.handle({type:'chat.send',botId:MAIN,text:'hello there'},new AbortController().signal);
   await until(()=>received().some(text=>text.includes('hello there')),{what:`the turn to reach ${engine}`});
   for(const text of received())expect(text).not.toContain('Reply rule:');
  }finally{await core.shutdown();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});}
 });
});
it('names the model its conversation runs on: the one it set, else the one ACP started it on',async()=>{
 const h=harness(),done=h.client.send('task','u');
 h.reply({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'},agentCapabilities:{loadSession:true}});await tick();
 h.reply({sessionId:'new',models:{currentModelId:'gemini-3.8-flash-high',availableModels:[{modelId:'gemini-3.8-flash-high'}]}});await tick();
 h.policy();await tick();h.policy();await tick();
 expect(h.items.find(i=>i.kind==='init')).toEqual({kind:'init',sessionId:'new',model:'gemini-3.8-flash-high'});
 h.client.close();await done.catch(()=>undefined);
});
