import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { discoverModels, normalizeModels, modelDiscoveryService, MODEL_LIST_FRESH_MS } from '../../src/core/agent/model-discovery';
import type { ModelDiscovery } from '../../src/contract/model-discovery';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(mode: string) {
 const dir=mkdtempSync(join(tmpdir(),'models-test-'));dirs.push(dir);const file=join(dir,'engine.cjs'),log=join(dir,'requests');
 writeFileSync(file, `
const fs=require('fs'),mode=${JSON.stringify(mode)},log=${JSON.stringify(log)};
if(process.argv.includes('auth')) {console.log(JSON.stringify({loggedIn:mode!=='signedout'}));process.exit(0)}
require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);fs.appendFileSync(log,line+'\\n');
 const send=result=>console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));
 if(mode==='timeout') return;if(mode==='exit') process.exit(1);
 if(m.type==='control_request') {console.log(JSON.stringify({type:'control_response',response:{request_id:m.request_id,subtype:'success',response:mode==='unsupported'?{}:{models:[{value:'new-claude',displayName:'New Claude'}]}}}));return}
 if(m.method==='initialize') send({protocolVersion:1,agentInfo:{name:'antigravity-acp',version:'1.4.3'}});
 if(m.method==='account/read') send({account:mode==='signedout'?null:{type:'apiKey'},requiresOpenaiAuth:true});
 if(m.method==='model/list') {if(mode==='error') console.log(JSON.stringify({id:m.id,error:{code:-32601,message:'SECRET'}}));else send({data:[{id:'internal-id',model:m.params.cursor?'second':'first',displayName:'Model'}],nextCursor:m.params.cursor?null:'next'})}
 if(m.method==='session/new') {if(mode==='signedout') console.log(JSON.stringify({id:m.id,error:{code:-32000,message:'SECRET auth URL'}}));else send(mode==='unsupported'?{}:{sessionId:'discovery',models:{currentModelId:'agy-model',availableModels:[{modelId:'agy-model',name:'AGY Model'}]}})}
});`);
 return {command:{file:process.execPath,prefixArgs:[file]},requests:()=>{try{return readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s));}catch{return [];}}};
}
it('normalizes provider IDs, rejects invalid IDs, removes hidden and duplicate choices',()=>{
 expect(normalizeModels('codex',[{id:'opaque',model:'slug',displayName:'Nice',supportedReasoningEfforts:[{reasoningEffort:'high'}]},{id:'duplicate',model:'slug'},{id:'hidden',hidden:true},{id:'bad\nID'}])).toEqual([{id:'slug',name:'Nice',isDefault:false,efforts:['high']}]);
 expect(normalizeModels('claude',[{value:'--dangerously-skip-permissions'}])).toEqual([]);
 expect(normalizeModels('claude',[{value:'default'}])[0]?.isDefault).toBe(true);
 expect(normalizeModels('agy',[{modelId:'m'}],'m')[0]?.isDefault).toBe(true);
});
it('Claude initializes without user content and reports unsupported catalogs',async()=>{
 const f=fixture('ready');expect((await discoverModels('claude',f.command)).models[0]?.id).toBe('new-claude');
 expect(f.requests()).toEqual([{type:'control_request',request_id:'models',request:{subtype:'initialize'}}]);
 expect((await discoverModels('claude',fixture('unsupported').command)).status).toBe('unsupported');
});
it('Codex awaits initialize, checks auth and follows pagination using model slugs',async()=>{
 const f=fixture('ready');const r=await discoverModels('codex',f.command);expect(r.status).toBe('ready');expect(r.models.map(m=>m.id)).toEqual(['first','second']);
 expect(f.requests().map(m=>m.method)).toEqual(['initialize','initialized','account/read','model/list','model/list']);
});
it.each(['claude','codex'] as const)('%s reports signed out without starting a turn',async engine=>{
 const f=fixture('signedout');expect((await discoverModels(engine,f.command)).status).toBe('signed-out');
 expect(f.requests().some(m=>/turn|prompt|login|authenticate/.test(m.method??''))).toBe(false);
});
it('reports missing runtime, timeout, exit and unsupported RPC without leaking diagnostics',async()=>{
 expect((await discoverModels('codex',{file:'/not/a/runtime'})).status).toBe('unavailable');
 expect((await discoverModels('codex',fixture('timeout').command,80)).status).toBe('error');
 expect((await discoverModels('codex',fixture('exit').command)).status).toBe('error');
 const r=await discoverModels('codex',fixture('error').command);expect(r.status).toBe('unsupported');expect(JSON.stringify(r)).not.toContain('SECRET');
});
const list=(id:string):ModelDiscovery=>({status:'ready',models:[{id,name:id,isDefault:true,efforts:null}],source:'s',message:'m'});
const bad=(status:ModelDiscovery['status']):ModelDiscovery=>({status,models:[],source:'s',message:status});
function scripted(options:Parameters<typeof modelDiscoveryService>[1]={}){
 let time=0;const calls:string[]=[];const next:{value:ModelDiscovery}={value:list('a')};
 const service=modelDiscoveryService(async(engine,folder)=>{calls.push(`${engine}:${folder}`);return next.value;},{now:()=>time,...options});
 return {service,calls,next,later:(ms:number)=>{time+=ms;}};
}
const drain=()=>new Promise(resolve=>setImmediate(resolve));
const ids=(found:ModelDiscovery)=>found.models.map(model=>model.id);
it('keeps a ready list: five openings start one query, an old one answers at once and is read behind',async()=>{
 const s=scripted();
 await Promise.all([s.service('codex','/x'),s.service('codex','/x')]);expect(s.calls).toHaveLength(1);
 for(let i=0;i<5;i++){s.later(12_000);expect(ids(await s.service('codex','/x'))).toEqual(['a']);}
 expect(s.calls).toHaveLength(1);
 s.next.value=list('b');s.later(MODEL_LIST_FRESH_MS);
 expect(ids(await s.service('codex','/x'))).toEqual(['a']);await drain();expect(s.calls).toHaveLength(2);
 expect(ids(await s.service('codex','/x'))).toEqual(['b']);expect(s.calls).toHaveLength(2);
});
it('holds one list per folder for Claude and Codex, and one for Antigravity',async()=>{
 const s=scripted();
 await s.service('claude','/x');await s.service('claude','/y');await s.service('agy','/x');await s.service('agy','/y');
 expect(s.calls).toEqual(['claude:/x','claude:/y','agy:/x']);
});
it('never keeps a failure or lets it replace a list; refresh asks the runtime; a sign-out drops the list',async()=>{
 const s=scripted();s.next.value=bad('error');
 expect((await s.service('claude','/x')).status).toBe('error');
 s.next.value=list('a');expect((await s.service('claude','/x')).status).toBe('ready');
 s.next.value=bad('error');
 expect((await s.service('claude','/x',true)).status).toBe('error');expect(ids(await s.service('claude','/x'))).toEqual(['a']);expect(s.calls).toHaveLength(3);
 // A failed look behind is not repeated at every reading.
 s.later(MODEL_LIST_FRESH_MS);await s.service('claude','/x');await drain();await s.service('claude','/x');await drain();expect(s.calls).toHaveLength(4);
 s.next.value=bad('signed-out');expect((await s.service('claude','/x',true)).status).toBe('signed-out');
 expect((await s.service('claude','/x')).status).toBe('signed-out');expect(s.calls).toHaveLength(6);
});
it('keeps at most 100 lists: the one read longest ago is asked for again',async()=>{
 const s=scripted();
 for(let i=0;i<=100;i++)await s.service('codex',`/${i}`);
 await s.service('codex','/100');await s.service('codex','/1');expect(s.calls).toHaveLength(101);
 await s.service('codex','/0');expect(s.calls).toHaveLength(102);
});
it('drops a list kept under another program',async()=>{
 let program='one';const s=scripted({stamp:()=>program});
 await s.service('codex','/x');program='two';s.next.value=list('b');
 expect(ids(await s.service('codex','/x'))).toEqual(['b']);expect(s.calls).toHaveLength(2);
});
it('stays over a restart: shown at once and read again behind; another program or a damaged file asks',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'models-kept-'));dirs.push(dir);const file=join(dir,'model-lists.json');
 await scripted({file,stamp:()=>'one'}).service('codex','/x');
 const next=scripted({file,stamp:()=>'one'});next.next.value=list('b');
 expect(ids(await next.service('codex','/x'))).toEqual(['a']);await drain();expect(next.calls).toHaveLength(1);
 expect(ids(await next.service('codex','/x'))).toEqual(['b']);
 const other=scripted({file,stamp:()=>'two'});other.next.value=list('c');expect(ids(await other.service('codex','/x'))).toEqual(['c']);
 // A field another build wrote is skipped; an entry that is not a whole ready list is not used.
 writeFileSync(file,JSON.stringify({extra:1,lists:[{key:'codex:/x',stamp:'',newer:true,result:{...list('d'),models:[...list('d').models,...list('-bad').models],more:2}},{key:'codex:/y',stamp:'',result:bad('error')}]}));
 const read=scripted({file});expect(ids(await read.service('codex','/x'))).toEqual(['d']);
 expect(ids(await read.service('codex','/y'))).toEqual(['a']);
 writeFileSync(file,'{broken');expect(ids(await scripted({file}).service('codex','/x'))).toEqual(['a']);
});
it('ACP advertises models without prompt, tools, authentication or persisted conversations',async()=>{
 const f=fixture('ready');const r=await discoverModels('agy',f.command);expect(r.models).toEqual([{id:'agy-model',name:'AGY Model',isDefault:true,efforts:null}]);
 expect(f.requests().map(m=>m.method)).toEqual(['initialize','session/new']);expect(f.requests()[1].params.mcpServers).toEqual([]);expect(f.requests()[1].params._meta.antigravity.enabledTools).toEqual([]);
 expect((await discoverModels('agy',fixture('signedout').command)).status).toBe('signed-out');expect((await discoverModels('agy',fixture('unsupported').command)).status).toBe('unsupported');
});
