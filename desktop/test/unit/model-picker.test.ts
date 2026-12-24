// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect,it } from 'vitest';
import { BotSettings } from '../../src/renderer/Settings';
import { fake, fakeClient, setReactActEnvironment } from '../helpers/typed-fakes';
import type {BotView} from '../../src/contract';
type Cmd={type:string}&Record<string,unknown>;
it('loads discovered choices, keeps unavailable IDs, retries, and saves only explicit selections',async()=>{
 setReactActEnvironment(true);
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host),calls:Cmd[]=[];
 let state:any={botId:'main',engines:['claude','codex','agy'],model:'custom-claude',subagentModel:'saved-subagent',codexModel:'retired',agyModel:null,effort:'medium'};
 let resolveAgy:(value:unknown)=>void=()=>{};let agyCalls=0;
 const client=fakeClient(async(cmd)=>{
  calls.push(cmd);
  if(cmd.type==='bot.settings')return state;
  if(cmd.type==='bot.configure'){state={...state,...cmd};return state;}
  if(cmd.type==='engine.models'){
   if(cmd.engine==='agy'&&++agyCalls===1)return new Promise(resolve=>{resolveAgy=resolve;});
   return {status:'ready',source:cmd.engine==='agy'?'Antigravity ACP session/new':'Claude Code initialization',message:'Catalog',models:[{id:'discovered',name:'Discovered model',isDefault:true,efforts:null}]};
  }
 });
 const select=(label:string)=>host.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
 const choose=async(label:string,value:string)=>act(async()=>{const e=select(label);e.value=value;e.dispatchEvent(new Event('change',{bubbles:true}));});
 try {
  await act(async()=>root.render(createElement(BotSettings,{client,bot:fake<BotView>({id:'main',heads:state.engines,phase:'asleep'})})));
  expect(host.textContent).toContain('Loading models');expect(select('Claude head model').value).toBe('custom-claude');expect(select("Claude workers' model").value).toBe('saved-subagent');
  expect(host.textContent).toContain('not in the current list');expect(calls.filter(c=>c.type==='bot.configure')).toEqual([]);
  expect(calls.filter(c=>c.type==='engine.models'&&c.engine==='claude')).toHaveLength(1);
  await act(async()=>resolveAgy({status:'signed-out',models:[],source:'Antigravity ACP',message:'ACP requires sign-in.'}));
  expect(host.textContent).toContain('ACP requires sign-in');expect(select('Antigravity head model').value).toBe('');
  await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="Refresh Antigravity head model"]')!.click());
  expect(select('Antigravity head model').options.length).toBe(2);
  await choose('Antigravity head model','discovered');expect(calls.at(-1)).toEqual({type:'bot.configure',botId:'main',agyModel:'discovered'});
  await choose('Claude head model','discovered');await choose("Claude workers' model",'discovered');await choose('Codex head model','');
  expect(state).toMatchObject({model:'discovered',subagentModel:'discovered',codexModel:null,effort:'medium',engines:['claude','codex','agy']});
 } finally {await act(async()=>root.unmount());host.remove();setReactActEnvironment(false);}
});

it('ignores discovery responses from a previously selected bot',async()=>{
 setReactActEnvironment(true);
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
 let finishOld:(value:unknown)=>void=()=>{};
 const client=fakeClient(async(cmd)=>{
  if(cmd.type==='bot.settings')return {botId:cmd.botId,engines:['codex'],model:null,subagentModel:null,agyModel:null,codexModel:String(cmd.botId)+'-saved',effort:null};
  if(cmd.botId==='old')return new Promise(resolve=>{finishOld=resolve;});
  return {status:'ready',source:'Codex',message:'',models:[{id:'new-model',name:'New model',isDefault:false,efforts:null}]};
 });
 const render=(id:string)=>root.render(createElement(BotSettings,{client,bot:fake<BotView>({id,heads:['codex'],phase:'asleep'})}));
 try {
  await act(async()=>render('old'));await act(async()=>render('new'));
  await act(async()=>finishOld({status:'ready',source:'Codex',message:'',models:[{id:'old-model',name:'Old model',isDefault:false,efforts:null}]}));
  const select=host.querySelector<HTMLSelectElement>('select[aria-label="Codex head model"]')!;
  expect(select.value).toBe('new-saved');expect([...select.options].map(o=>o.value)).toEqual(['','new-saved','new-model']);
 }finally{await act(async()=>root.unmount());host.remove();setReactActEnvironment(false);}
});

it('shows the last list at once on the next opening; Refresh asks the engine and a failure keeps the list',async()=>{
 setReactActEnvironment(true);
 const host=document.createElement('div');document.body.append(host);let root=createRoot(host);
 const asked:Cmd[]=[];let answer:(value:unknown)=>void=()=>{};let hold=false;
 const ready={status:'ready',source:'Codex',message:'Catalog',models:[{id:'m1',name:'Model one',isDefault:false,efforts:null}]};
 const client=fakeClient(async(cmd)=>{
  if(cmd.type==='bot.settings')return {botId:'b',engines:['codex'],model:null,subagentModel:null,agyModel:null,codexModel:'m1',effort:null};
  if(cmd.type!=='engine.models')return undefined;
  asked.push(cmd);
  return hold?new Promise(resolve=>{answer=resolve;}):ready;
 });
 const render=()=>root.render(createElement(BotSettings,{client,bot:fake<BotView>({id:'b',heads:['codex'],phase:'asleep'})}));
 const shown=()=>host.querySelector('select[aria-label="Codex head model"]')!.querySelector('.model-selected-text')!.textContent;
 const refresh=()=>host.querySelector<HTMLButtonElement>('[aria-label="Refresh Codex head model"]')!;
 try {
  await act(async()=>render());expect(shown()).toBe('Model one');
  await act(async()=>root.unmount());root=createRoot(host);hold=true;
  await act(async()=>render());
  // The engine has not answered: the name and the list are there, and nothing says loading.
  expect(shown()).toBe('Model one');expect(host.textContent).not.toContain('Loading');expect(refresh().disabled).toBe(false);
  await act(async()=>answer(ready));
  await act(async()=>refresh().click());
  expect(asked.at(-1)).toEqual({type:'engine.models',engine:'codex',botId:'b',refresh:true});
  expect(shown()).toBe('Model one');expect(refresh().disabled).toBe(true);
  await act(async()=>answer({status:'error',source:'Codex',message:'Timed out here.',models:[]}));
  expect(shown()).toBe('Model one');expect(host.textContent).toContain('Timed out here.');expect(refresh().disabled).toBe(false);
  expect(asked).toHaveLength(3);
 }finally{await act(async()=>root.unmount());host.remove();setReactActEnvironment(false);}
});

it('says there is no catalog for an empty reply instead of loading for ever',async()=>{
 setReactActEnvironment(true);
 const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
 const client=fakeClient(async(cmd)=>cmd.type==='bot.settings'?{botId:'b',engines:['codex'],model:null,subagentModel:null,agyModel:null,codexModel:'m1',effort:null}:cmd.type==='engine.models'?null:undefined);
 try {
  await act(async()=>root.render(createElement(BotSettings,{client,bot:fake<BotView>({id:'b',heads:['codex'],phase:'asleep'})})));
  expect(host.textContent).not.toContain('Loading');
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Refresh Codex head model"]')!.disabled).toBe(false);
 }finally{await act(async()=>root.unmount());host.remove();setReactActEnvironment(false);}
});
