// Antigravity app workers run in Full permission by default, with agy's own read/search/web/image tools turned on
// (docs/agy-engine.md "Workers: Full permission and native tools"). The head (main chat) keeps its own setting and ['finish'].
// An explicit user choice of approval mode (settings.json agyBypassPermissions: false) wins and keeps the old inventory.
import {afterEach,expect,it} from 'vitest';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Bot} from '../../src/core/bot';
import {botPrompts} from '../../src/core/prompts';
import {ProcessLedger} from '../../src/core/process/ledger';
import {mainProfile} from '../../src/core/store/workspace';
import {launchSettings} from '../../src/core/settings';
import {AgyAcpProtocol,ACP_TOOLS} from '../../src/core/agent/agy-acp';
import {AgyWorkers,type AgyWorkerHead} from '../../src/core/agent/agy-workers';
import {AGY_WORKERS_FULL_BY_DEFAULT,AGY_WORKER_NATIVE_TOOLS_ENABLED,agyWorkerBypass,agyWorkerEnabledTools} from '../../src/core/agent/agy-worker-policy';
import type {AgyConfig} from '../../src/core/agent/agy';
import {until} from '../helpers';

const dirs:string[]=[],clients:AgyAcpProtocol[]=[],managers:AgyWorkers[]=[],bots:Bot[]=[];
afterEach(async()=>{clients.splice(0).forEach(c=>c.close());for(const m of managers.splice(0))await m.close();for(const b of bots.splice(0))await b.shutdown({tidy:false});for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});});
const tick=async()=>{for(let i=0;i<15;i++)await Promise.resolve();};
const tmp=(name:string)=>{const d=mkdtempSync(join(tmpdir(),name));dirs.push(d);return d;};
const NEVER=['run_command','invoke_subagent','start_subagent','ask_question','run_workflow','schedule'];

/** The enabledTools a protocol sends on session/new for this config. */
async function enabledToolsOf(extra:Partial<AgyConfig>){
 const frames:any[]=[];
 const client=new AgyAcpProtocol({command:'never-launched',cwd:'/owned',sessionId:'s',resume:false,...extra},m=>frames.push(m),()=>{},()=>{});clients.push(client);
 void client.send('task','u').catch(()=>{});
 client.receive({jsonrpc:'2.0',id:frames.findLast(f=>f.method&&f.id).id,result:{protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'}}});await tick();
 const frame=frames.findLast(f=>f.method==='session/new');
 return frame.params._meta.antigravity.enabledTools as string[];
}

it('names the worker defaults in one place: Full permission and native tools on',()=>{
 expect(AGY_WORKERS_FULL_BY_DEFAULT).toBe(true);expect(AGY_WORKER_NATIVE_TOOLS_ENABLED).toBe(true);
});

it('worker tool inventory: read, search, web and image tools in Full permission; never the shell, subagents or questions',()=>{
 const tools=agyWorkerEnabledTools({full:true,specLocked:true});
 expect(tools).toEqual(['finish','view_file','list_directory','search_directory','find_file','search_web','read_url_content','generate_image']);
 for(const name of NEVER)expect(tools).not.toContain(name);
 // create_file / edit_file only for a worker that may write spec/ (a native write is not under the app's spec guard).
 expect(tools).not.toContain('create_file');expect(tools).not.toContain('edit_file');
 const writer=agyWorkerEnabledTools({full:true,specLocked:false});
 expect(writer).toEqual([...tools,'create_file','edit_file']);
 for(const name of NEVER)expect(writer).not.toContain(name);
});

it('worker in approval mode keeps the old inventory',()=>{
 expect(agyWorkerEnabledTools({full:false,specLocked:true})).toEqual(ACP_TOOLS);
 expect(agyWorkerEnabledTools({full:false,specLocked:false})).toEqual(ACP_TOOLS);
 expect(ACP_TOOLS).toEqual(['finish']);
});

it('a worker session in Full permission sends the larger list; the head and an approval-mode worker send finish only',async()=>{
 expect(await enabledToolsOf({worker:true,bypassPermissions:true})).toEqual(agyWorkerEnabledTools({full:true,specLocked:true}));
 expect(await enabledToolsOf({worker:true,bypassPermissions:false})).toEqual(ACP_TOOLS);
 expect(await enabledToolsOf({worker:false,bypassPermissions:true})).toEqual(ACP_TOOLS);
 expect(await enabledToolsOf({worker:false,bypassPermissions:false})).toEqual(ACP_TOOLS);
});

it('the native write tools follow the same spec guard as the bridge: only a worker on a spec writer model gets them',async()=>{
 const locked=await enabledToolsOf({worker:true,bypassPermissions:true,model:'gemini-3-pro',specWriters:['opus']});
 expect(locked).not.toContain('create_file');expect(locked).not.toContain('edit_file');
 const unknown=await enabledToolsOf({worker:true,bypassPermissions:true,model:null});
 expect(unknown).not.toContain('edit_file');
 const open=await enabledToolsOf({worker:true,bypassPermissions:true,model:'gemini-3-pro',specWriters:['gemini']});
 expect(open).toContain('create_file');expect(open).toContain('edit_file');
});

it('resolves a worker\'s permission mode: the app\'s answer when there is one, the head\'s own without it, approval when it cannot be read',()=>{
 expect(agyWorkerBypass({bypassPermissions:false,workerBypassPermissions:()=>true})).toBe(true);
 expect(agyWorkerBypass({bypassPermissions:true,workerBypassPermissions:()=>false})).toBe(false);
 expect(agyWorkerBypass({bypassPermissions:true})).toBe(true);expect(agyWorkerBypass({bypassPermissions:false})).toBe(false);expect(agyWorkerBypass({})).toBe(false);
 expect(agyWorkerBypass({bypassPermissions:true,workerBypassPermissions:()=>{throw Error('bot gone');}})).toBe(false);
 expect(agyWorkerBypass({workerBypassPermissions:(()=>'yes') as any})).toBe(false);
});

it('settings: workers default to Full when nothing was chosen; any explicit choice, and anything unreadable, is kept',()=>{
 expect(launchSettings({}).agyBypassPermissions).toBe(false);
 expect(launchSettings({}).agyWorkerBypassPermissions).toBe(true);
 expect(launchSettings({agyBypassPermissions:null as any}).agyWorkerBypassPermissions).toBe(true);
 expect(launchSettings({agyBypassPermissions:false}).agyWorkerBypassPermissions).toBe(false);
 expect(launchSettings({agyBypassPermissions:true}).agyWorkerBypassPermissions).toBe(true);
 // A value that is not a boolean is not "unset": fail closed.
 for(const bad of ['true','false',1,0,{}, []])expect(launchSettings({agyBypassPermissions:bad as any}).agyWorkerBypassPermissions).toBe(false);
 // Claude and Codex choices are not read for it.
 expect(launchSettings({claudeBypassPermissions:true,codexBypassPermissions:true,agyBypassPermissions:false}).agyWorkerBypassPermissions).toBe(false);
});

it('a worker run starts in the mode read when it starts; the head\'s own mode is not changed',async()=>{
 const home=tmp('botling-agy-worker-full-');
 let full=true;const starts:AgyConfig[]=[];
 const m=new AgyWorkers({command:'not-executed',cwd:home,acpHome:home,sessionId:'owner',resume:false,bypassPermissions:false,systemPrompt:'You are the coordinator',workerInstructions:'fixture',model:'gemini-head',workerBypassPermissions:()=>full},()=>{},()=>{},(config)=>{
  starts.push(config);
  const head:AgyWorkerHead={start(){},send(){},answer(){},async terminate(){return {killed:[],forced:false};}};return head;
 });managers.push(m);
 await m.tool('app_handoff',{instructions:'first'});
 expect(starts[0]).toMatchObject({worker:true,bypassPermissions:true});
 // The user chose approval meanwhile: the next worker starts under it, with no restart of the coordinator.
 full=false;
 await m.tool('app_handoff',{instructions:'second'});
 expect(starts[1]).toMatchObject({worker:true,bypassPermissions:false});
});

it('without an app answer a worker keeps its head\'s mode, as before',async()=>{
 const home=tmp('botling-agy-worker-full-old-');
 const starts:AgyConfig[]=[];
 const m=new AgyWorkers({command:'not-executed',cwd:home,acpHome:home,sessionId:'owner',resume:false,bypassPermissions:true,systemPrompt:'You are the coordinator',workerInstructions:'fixture'},()=>{},()=>{},(config)=>{
  starts.push(config);
  const head:AgyWorkerHead={start(){},send(){},answer(){},async terminate(){return {killed:[],forced:false};}};return head;
 });managers.push(m);
 await m.tool('app_handoff',{instructions:'first'});
 expect(starts[0]).toMatchObject({worker:true,bypassPermissions:true});
});

it('the bot gives its Antigravity head a live worker mode read from the app\'s launch settings (the head\'s own mode stays the head\'s)',async()=>{
 const dir=tmp('agy-worker-full-bot-'),profile=mainProfile(dir),launches:any[]=[],events:any[]=[];
 mkdirSync(profile.storeDir,{recursive:true});
 writeFileSync(join(profile.storeDir,'bot.json'),JSON.stringify({engine:'agy',heads:{engines:['agy'],answerWith:'agy'}}));
 let launch:any={subagentHourCache:false,agyBypassPermissions:false,agyWorkerBypassPermissions:true};
 const b=new Bot({profile,launch:()=>launch,deferStartup:true,ledger:new ProcessLedger(join(dir,'ledger.json')),headConfig(){throw Error('No other agent');},agyConfig(_p,c){launches.push(c);return c;},prompts:()=>botPrompts({profile,engine:'agy'}),emit:e=>events.push(e),log(){},approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10});bots.push(b);
 const {turnId}=b.send('go');await until(()=>events.some(e=>e.type==='turn.finished'&&e.turnId===turnId));
 expect(launches).toHaveLength(1);
 expect(launches[0].bypassPermissions).toBe(false);
 expect(typeof launches[0].workerBypassPermissions).toBe('function');
 expect(agyWorkerBypass(launches[0])).toBe(true);
 launch={subagentHourCache:false,agyBypassPermissions:false,agyWorkerBypassPermissions:false};
 expect(agyWorkerBypass(launches[0])).toBe(false);
 // A launch answer from before this setting existed: the head's own value.
 launch={subagentHourCache:false,agyBypassPermissions:true};
 expect(agyWorkerBypass(launches[0])).toBe(true);
 launch={subagentHourCache:false,agyBypassPermissions:false};
 expect(agyWorkerBypass(launches[0])).toBe(false);
});
