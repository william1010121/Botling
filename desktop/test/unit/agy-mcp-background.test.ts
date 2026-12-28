// run_command's soft wait (user decision 2026-12-20, option B): a command still running at min(120 s, worker cache window
// − 10 s) is not killed; the call returns at once saying it is still running in the background, with a status file the
// worker reads to see it finish. Stop and the bridge's close still end it. macOS only (the bridge's command sandbox).
import {afterEach,describe,expect,it,vi} from 'vitest';
vi.mock('../../src/core/agent/agy-capabilities',()=>({agyWorkerRuntimeEnabled:()=>false}));
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mainProfile} from '../../src/core/store/workspace';
import {Bot} from '../../src/core/bot';
import {botPrompts} from '../../src/core/prompts';
import {ProcessLedger} from '../../src/core/process/ledger';
import {AgyMcpBridge,AGY_COMMAND_WAIT_MS,agyCommandWaitMs} from '../../src/core/agent/agy-mcp';
import {AgyWorkers,type AgyWorkerHead} from '../../src/core/agent/agy-workers';
import type {AgyConfig} from '../../src/core/agent/agy';
import {until} from '../helpers';

const dirs:string[]=[],bridges:AgyMcpBridge[]=[],managers:AgyWorkers[]=[],bots:Bot[]=[];
afterEach(async()=>{
 await Promise.all(bridges.splice(0).map(b=>b.close()));
 for(const m of managers.splice(0))await m.close();
 for(const b of bots.splice(0))await b.shutdown({tidy:false});
 for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true});
});
const tmp=(name:string)=>{const d=mkdtempSync(join(tmpdir(),name));dirs.push(d);return d;};
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
type Ran={exitCode:number|null;output:string;running?:boolean;pid?:number;job?:string;statusFile?:string};

function setup(waitMs?:number){
 const cwd=tmp('botling-agy-bg-');mkdirSync(join(cwd,'private-profile'));
 const b=new AgyMcpBridge(cwd,join(cwd,'private-profile'),undefined,undefined,undefined,()=>false,undefined,[],undefined,undefined,undefined,{},[],true,waitMs);
 bridges.push(b);return {b,cwd};
}
async function run(b:AgyMcpBridge,command:string){b.grant('botling_run_command',{command});return await b.invoke('run_command',{command}) as Ran;}

describe('agyCommandWaitMs',()=>{
 it('is 120 s with no window, else the window less 10 s, between 10 s and 120 s',()=>{
  expect(AGY_COMMAND_WAIT_MS).toBe(120_000);
  expect(agyCommandWaitMs(null)).toBe(120_000);
  expect(agyCommandWaitMs(10_000)).toBe(10_000);
  expect(agyCommandWaitMs(20_000)).toBe(10_000);
  expect(agyCommandWaitMs(90_000)).toBe(80_000);
  expect(agyCommandWaitMs(120_000)).toBe(110_000);
  expect(agyCommandWaitMs(180_000)).toBe(120_000);
  expect(agyCommandWaitMs(86_400_000)).toBe(120_000);
 });
 it('a corrupt window keeps the plain 120 s',()=>{
  for(const bad of [-5,0,Number.NaN,Number.POSITIVE_INFINITY,Number.NEGATIVE_INFINITY,undefined,'90000' as unknown as number])expect(agyCommandWaitMs(bad)).toBe(120_000);
 });
});

describe.runIf(process.platform==='darwin')('run_command soft wait',()=>{
 it('a short command still answers when it ends, with its exit code and output',async()=>{
  const {b}=setup(5_000);
  const r=await run(b,"printf 'hello'; exit 3");
  expect(r).toEqual({exitCode:3,output:'hello'});
 });

 it('a command past the soft wait returns at once, keeps running, and its status file shows it finish',async()=>{
  const {b,cwd}=setup(150);
  const command="printf 'started\\n'; echo $$ > shell.pid; while [ ! -f go ]; do sleep 0.02; done; printf 'finished\\n'; exit 4";
  const r=await run(b,command);
  expect(r.running).toBe(true);expect(r.exitCode).toBeNull();
  expect(r.output).toMatch(/still running in background/);
  expect(r.output).toContain('started');
  expect(r.job).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  expect(typeof r.pid).toBe('number');expect(r.output).toContain(`pid ${r.pid}`);
  expect(r.output).toContain(r.statusFile!);expect(r.output).toContain(`cat '${r.statusFile}'`);
  const shell=Number(await until(()=>existsSync(join(cwd,'shell.pid'))&&readFileSync(join(cwd,'shell.pid'),'utf8').trim(),{what:'shell pid'}));
  expect(alive(shell)).toBe(true);
  expect(readFileSync(r.statusFile!,'utf8')).toMatch(/^status: running/);
  writeFileSync(join(cwd,'go'),'');
  const done=await until(()=>{const s=readFileSync(r.statusFile!,'utf8');return /^status: exited 4/.test(s)&&s;},{what:'the exit in the status file'});
  expect(done).toContain('started');expect(done).toContain('finished');
  await until(()=>!alive(shell),{what:'the shell to exit'});
 });

 it('the rpc result of a backgrounded command is not an error',async()=>{
  const {b,cwd}=setup(100);const endpoint=await b.start();
  const command="while [ ! -f go ]; do sleep 0.02; done";
  b.grant('botling_run_command',{command});
  const res=await fetch(endpoint.url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'run_command',arguments:{command}}})});
  const body=await res.json() as {result:{isError:boolean;content:{text:string}[]}};
  expect(body.result.isError).toBe(false);expect(body.result.content[0]!.text).toMatch(/still running in background/);
  writeFileSync(join(cwd,'go'),'');
 });

 it('closing the bridge ends a backgrounded command and its child, and removes its status file',async()=>{
  const {b,cwd}=setup(100);
  const r=await run(b,"sleep 60 & echo $! > child.pid; wait");
  expect(r.running).toBe(true);
  const child=Number(await until(()=>existsSync(join(cwd,'child.pid'))&&readFileSync(join(cwd,'child.pid'),'utf8').trim(),{what:'child pid'}));
  expect(alive(child)).toBe(true);
  await b.close();
  expect(alive(child)).toBe(false);expect(alive(r.pid!)).toBe(false);
  expect(existsSync(r.statusFile!)).toBe(false);
 });

 it('Stop (cancel) ends a backgrounded command as it does a waiting one',async()=>{
  const {b,cwd}=setup(100);
  const r=await run(b,"sleep 60 & echo $! > child.pid; wait");
  const child=Number(await until(()=>existsSync(join(cwd,'child.pid'))&&readFileSync(join(cwd,'child.pid'),'utf8').trim(),{what:'child pid'}));
  await b.cancel();
  expect(alive(child)).toBe(false);
  await until(()=>/^status: exited/.test(readFileSync(r.statusFile!,'utf8')),{what:'the end in the status file'});
 });

 it('a chatty backgrounded command keeps its status file bounded',async()=>{
  const {b,cwd}=setup(100);
  const r=await run(b,"printf 'HEAD'; while [ ! -f go ]; do sleep 0.02; done; head -c 400000 /dev/zero | tr '\\0' a; printf 'TAIL'");
  writeFileSync(join(cwd,'go'),'');
  const done=await until(()=>{const s=readFileSync(r.statusFile!,'utf8');return /^status: exited 0/.test(s)?s:'';},{what:'the exit in the status file'});
  expect(done).toContain('HEAD');expect(done.trimEnd().endsWith('TAIL')).toBe(true);expect(done.length).toBeLessThan(32_000);
 });
});

describe('the worker cache window reaches an Antigravity worker\'s bridge',()=>{
 const worker=(extra:Partial<AgyConfig>)=>{
  const home=tmp('botling-agy-bg-workers-'),starts:AgyConfig[]=[];
  const m=new AgyWorkers({command:'not-executed',cwd:home,acpHome:home,sessionId:'owner',resume:false,systemPrompt:'c',workerInstructions:'w',...extra},()=>{},()=>{},(config)=>{
   starts.push(config);const head:AgyWorkerHead={start(){},send(){},answer(){},async terminate(){return {killed:[],forced:false};}};return head;
  });managers.push(m);return {m,starts};
 };
 it('a worker on a model with a window waits min(120 s, window − 10 s); one with none waits 120 s',async()=>{
  const asked:[string,string|null][]=[];
  const {m,starts}=worker({model:'gemini-helium-high',cacheWindowMs:(engine,model)=>{asked.push([engine,model]);return model==='gemini-helium-high'?90_000:null;}});
  await m.tool('app_handoff',{instructions:'one'});
  expect(asked).toEqual([['agy','gemini-helium-high']]);
  expect(starts[0]!.commandWaitMs).toBe(80_000);
  await m.tool('app_handoff',{instructions:'two',model:'gemini-other'});
  expect(starts[1]!.commandWaitMs).toBe(120_000);
 });
 it('no window source, or one that throws: 120 s',async()=>{
  const a=worker({model:'gemini-helium-high'});await a.m.tool('app_handoff',{instructions:'one'});expect(a.starts[0]!.commandWaitMs).toBe(120_000);
  const b=worker({model:'gemini-helium-high',cacheWindowMs:()=>{throw new Error('settings unreadable');}});
  await b.m.tool('app_handoff',{instructions:'one'});expect(b.starts[0]!.commandWaitMs).toBe(120_000);
 });
 it('the bot gives its Antigravity head the window from the live launch settings',async()=>{
  const dir=tmp('agy-bg-bot-'),profile=mainProfile(dir),launches:AgyConfig[]=[],events:{type:string;turnId?:string}[]=[];
  mkdirSync(profile.storeDir,{recursive:true});
  writeFileSync(join(profile.storeDir,'bot.json'),JSON.stringify({engine:'agy',heads:{engines:['agy'],answerWith:'agy'}}));
  let launch:{subagentHourCache:boolean;workerCacheWindow?:Record<string,unknown>}={subagentHourCache:false};
  const b=new Bot({profile,launch:()=>launch,deferStartup:true,ledger:new ProcessLedger(join(dir,'ledger.json')),headConfig(){throw Error('No other agent');},
   agyConfig(_p,c){launches.push(c);return c;},prompts:()=>botPrompts({profile,engine:'agy'}),emit:e=>events.push(e as {type:string;turnId?:string}),log(){},
   approvalTimeoutMs:100,idleMs:60000,interruptGraceMs:10});bots.push(b);
  const {turnId}=b.send('go');await until(()=>events.some(e=>e.type==='turn.finished'&&e.turnId===turnId));
  const source=launches[0]!.cacheWindowMs!;
  expect(source('agy','gemini-helium-high')).toBe(90_000);
  launch={subagentHourCache:false,workerCacheWindow:{'agy/gemini-helium':30}};
  expect(source('agy','gemini-helium-high')).toBe(30_000);
  expect(source('agy','unknown-model')).toBe(3_000_000);
  expect(source('codex',null)).toBe(3_000_000);
  launch={subagentHourCache:false,workerCacheWindow:{'codex/gpt-x':'none'}};
  expect(source('codex','gpt-x')).toBeNull();
 });
});
