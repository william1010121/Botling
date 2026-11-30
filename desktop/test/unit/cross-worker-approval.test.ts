// Only the ACP subprocess is replaced. A real CodexHead and the bot's normal approval cards relay the decision.
import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { Bot } from "../../src/core/bot";
import { CodexHead, CodexSession, CodexThreads } from "../../src/core/agent/codex";
import type { AgyConfig } from "../../src/core/agent/agy";
import type { HeadHandlers } from "../../src/core/agent/head";
import { ProcessLedger } from "../../src/core/process/ledger";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import { launchSettings } from "../../src/core/settings";
import { tempDir, until } from "../helpers";

const children = vi.hoisted(() => [] as { config:AgyConfig; handlers:HeadHandlers; answer: ReturnType<typeof vi.fn> }[]);
vi.mock("../../src/core/agent/agy-acp-head", async original => {
  const { HEAD_CAPABILITIES } = await import("../../src/core/agent/head-adapter");
  return {
  ...await original<typeof import("../../src/core/agent/agy-acp-head")>(),
  AgyAcpHead: class {
    readonly engine = "agy" as const; readonly capabilities = HEAD_CAPABILITIES.agy;
    answer = vi.fn();
    constructor(readonly config:AgyConfig,readonly handlers:HeadHandlers){ children.push(this); }
    start(){ this.handlers.onItem({kind:"init",sessionId:this.config.sessionId}); }
    send(){}
    async terminate(){ return {killed:[],forced:false}; }
  },
  };
});
afterEach(()=>{children.length=0;});

it("relays an ACP worker's exact input through the Codex owner's Allow card and refuses altered input", async () => {
  const dir=tempDir("cross-approval"), profile=mainProfile(dir);
  mkdirSync(profile.storeDir,{recursive:true});
  const events:any[]=[];
  let mode: Partial<ReturnType<typeof launchSettings>>={agyBypassPermissions:true,agyWorkerBypassPermissions:false};
  let routeModel:string|null=null;
  const bot=new Bot({profile,deferStartup:true,ledger:new ProcessLedger(join(dir,"ledger.json")),
    headConfig(){throw Error("no Claude process");},agyConfig:(_p,c)=>({...c,transport:"acp",acpHome:dir}),
    launch:()=>({...launchSettings({}),...mode,workerRoutes:{codex:{engine:"agy",model:routeModel}}}),
    prompts:()=>botPrompts({profile,engine:"codex"}),emit:event=>events.push(event),log(){},idleMs:60000,approvalTimeoutMs:60000,interruptGraceMs:10});
  bot.configure({agyWorkerModel:"gemini-worker",agyWorkerEffort:"low"});
  const head=new CodexHead({cwd:dir,command:process.execPath,sessionId:"owner",resume:false,threads:new CodexThreads(dir),
    instructions:"test",workerInstructions:"worker",model:"gpt-6.2-sol",effort:"xhigh",workerCore:bot.workers.workerCore},
    {onItem:item=>(bot as any).onItem(head,item),onExit(){}});
  (bot as any).head=head;head.running=true;
  const session=head.session;
  session.start();session.receive(JSON.stringify({id:1,result:{}}));session.receive(JSON.stringify({id:2,result:{thread:{id:"coord"}}}));
  let id=100;
  const send=async (extra:Record<string,unknown>={})=>{
    const count=children.length;
    session.receive(JSON.stringify({id:++id,method:"item/tool/call",params:{threadId:"coord",turnId:"t1",callId:String(id),tool:"app_handoff",arguments:{instructions:"test",...extra}}}));
    return until(()=>children[count]);
  };
  try {
    const child=await send();
    expect(child.config).toMatchObject({model:"gemini-worker",effort:"low",bypassPermissions:false});
    const input={path:"file.txt",content:"scope"};
    const ask=(requestId:string)=>child.handlers.onItem({kind:"permission",requestId:"acp:"+requestId,tool:"write_file",summary:"write fixture",input});
    ask("exact");
    const card=await until(()=>events.find(e=>e.message?.approval)?.message);
    expect(bot.choose(card.id,0)).toEqual({accepted:true});
    expect(child.answer).toHaveBeenCalledWith("acp:exact",true,input,undefined);
    ask("altered");
    const task=session.core.all()[0]!;
    head.answer(`worker:${task.id}:1:altered`,true,{...input,content:"other"});
    expect(child.answer).toHaveBeenCalledWith("acp:altered",false,input,undefined);
    mode={agyBypassPermissions:false,agyWorkerBypassPermissions:true};routeModel="gemini-route";
    expect((await send()).config).toMatchObject({model:"gemini-route",effort:"low",bypassPermissions:true});
    mode={};
    expect((await send({model:"gemini-explicit",effort:"high"})).config).toMatchObject({model:"gemini-explicit",effort:"high",bypassPermissions:launchSettings({}).agyWorkerBypassPermissions});
  } finally {
    await session.core.close(); head.running=false; await bot.shutdown({tidy:false});
  }
});

function runningCodexWorker() {
  const notify=vi.fn(()=>({ok:true}));
  const session=new CodexSession({cwd:"/tmp",workerNotify:notify,instructions:"worker",workerInstructions:null,ownerSession:"owner",
    resumeThread:null,model:null,workerModel:null,effort:null,restoredWorkers:[]});
  session.start();session.receive(JSON.stringify({id:1,result:{}}));session.receive(JSON.stringify({id:2,result:{thread:{id:"worker"}}}));
  session.send("start");session.receive(JSON.stringify({id:3,result:{turn:{id:"current"}}}));
  return {session, notify};
}

it.each([
  { reason: "wrong thread", threadId: "other", turnId: "current", tool: "app_notify_owner" },
  { reason: "stale turn", threadId: "worker", turnId: "previous", tool: "app_notify_owner" },
  { reason: "coordinator-only tool", threadId: "worker", turnId: "current", tool: "app_note_edit" },
])("a standalone Codex worker refuses $reason without dispatching", ({ threadId, turnId, tool }) => {
  const { session, notify } = runningCodexWorker();
  const args = tool === "app_notify_owner" ? { kind: "report", message: "unexpected" } : { id: "cell", text: "unexpected" };
  const output = session.receive(JSON.stringify({ id: 8, method: "item/tool/call", params: { threadId, turnId, tool, callId: "attempt", arguments: args } }));
  // The output is the complete set of effects: a refusal only, including no browser/Note dispatch.
  expect(output).toMatchObject([{ kind: "write", value: { id: 8, result: { success: false } } }]);
  expect(notify).not.toHaveBeenCalled();
  expect(session.core.all()).toEqual([]);
});

it("a standalone Codex worker sends one owner note for a replayed tool call",()=>{
  const { session, notify } = runningCodexWorker();
  const call=(message:string)=>session.receive(JSON.stringify({id:9,method:"item/tool/call",params:{threadId:"worker",turnId:"current",callId:"note",tool:"app_notify_owner",arguments:{kind:"report",message}}}));
  const first=call("ready");
  expect(first).toMatchObject([{kind:"write",value:{result:{success:true}}}]);
  expect(call("ready")).toEqual(first);
  expect(call("changed")).toMatchObject([{kind:"write",value:{result:{success:false}}}]);
  expect(notify).toHaveBeenCalledTimes(1);
});
