// Antigravity's app-managed workers (shared-core spec 4.2). Each worker is its own ACP process (an AgyAcpHead with
// `worker: true`). What is the engine's lives here, in `AgyAcpAdapter`: the head's config and process identities,
// ACP's items translated into WorkerEvents, process-group cleanup and crash recovery, and approvals answered only with
// the exact input they asked. Everything else (state, text, the end and its report, the approvals table, report
// checkpoints) is the shared WorkerCore's. `AgyWorkers` keeps the constructor and methods agy-acp-head.ts uses, over the
// member's core the bot injects (its worker ledger, importing <acpHome>/workers.json once); without one (tests), a core
// over <acpHome>/workers.json (AgyLegacyStore).
import { workerModelOrHead } from "../../contract/worker-default-model";
import { effortForModel } from "../../contract/efforts";
import { agyCommandsEnded, agyCommandsGoOn, NOTE_AGY_CARRIED, neverFinishedNote, workerEndedNote, workerLateNote } from "../prompt-arch/notes";
import { endedLines, handLate, outputTail, type LateHost } from "./late-background";
import {composeAgyWorkerStandalone} from '../prompt-arch/compose';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import type {HeadHandlers} from './head';
import type {StreamItem} from './stream';
import type {HeadItem} from './codex';
import type {AgyConfig} from './agy';
import {resolveHandoffModel, type HandoffArgs, type AdvertisedModel} from "../worker-core/adapter";
import {readCodexModels,resolveCodexModel} from "./codex-models";
import { agyWorkerExited, agyWorkerStarting } from "./agy-worker-storage";
import {agyWorkerBypass} from './agy-worker-policy';
import {agyCommandWaitMs,type AgyBackgroundCommands} from './agy-mcp';
import {MONITOR_HOLD_MS} from './claude-worker-proc';
import {groupAlive,processStartTime} from '../process/kill-tree';
import {endTree,type TerminateResult} from '../process/tree';
import {MARK_ENV,workerMark} from '../process/leftovers';
import {movedTaskError,type ProcessIdentity,type WorkerHost,type WorkerInfo,type WorkerOwner,type WorkerOwnerResult,type WorkerSendResult} from './workers';
import {AgyLegacyStore,WorkerCore,wireStatus,type HandoffRequest,type RecoverResult,type RunEnd,type RunHandle,type WorkerAdapter,type WorkerCoreFactory,type WorkerCoreOptions,type WorkerEvent,type WorkerLedgerRecord,type WorkerStore} from '../worker-core';

type WorkerHeadHandlers = Omit<HeadHandlers,"onItem"> & { onItem(item:HeadItem):void };

export interface AgyWorkerHead {
  /** A routed worker's factory can substitute the actual profile for the coordinator's staging path. */
  readonly config?: Pick<AgyConfig, "acpHome">;
  start():void;send(text:string,uuid:string):void;
  /** Words into the run under way, at its next tool result (AgyAcpHead.offerInsert); absent or false: it cannot take them. */
  offerInsert?(id:string,text:string):boolean;
  /** Commands its run_command left running; absent (a Codex head): the run ends with its turn. */
  readonly backgroundCommands?:AgyBackgroundCommands;
  answer(id:string,allow:boolean,input:Record<string,unknown>,message?:string):void;
  terminate(graceMs?:number):Promise<TerminateResult>;
  /** Whether its process tree is gone, checked now (absent or undefined: only terminate's answer tells). */
  gone?():boolean|undefined;
}

const canonical=(v:any):string=>v&&typeof v==='object'?Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
const CLEANUP_INCOMPLETE='Worker cleanup incomplete; task remains blocked.';
const CRASH_UNVERIFIED='Worker crash cleanup has not been verified; process registration is missing or an owned group may survive. Cancellation and continuation remain blocked.';
const BUSY='This ACP worker is busy or cleaning up; try again after its report.';

/** One run's head, and the approvals it asked (by ACP's request id, without its `acp:` prefix). */
interface AgyRun {
  record:Readonly<WorkerLedgerRecord>;
  handle:RunHandle;head?:AgyWorkerHead;approvals:Map<string,Record<string,unknown>>;sawText:boolean;ended:boolean;
  /** Words steered into the run and not read yet (by offer id). */
  offered:Map<string,string>;
  /** A prompt is under way; `text`: the last text block so far (`closed`: the next delta starts another). */
  turn:boolean;text:string;closed:boolean;
  /** Its conversation is open (ACP named it): before that, nothing has reached it. */
  opened?:boolean;
  /** Set once the run is held for its background commands; `limit`: the timer of the oldest one still running. */
  held?:boolean;limit?:ReturnType<typeof setTimeout>;
  /** Its model's worker cache window (null: no limit), and when its last turn ended. */
  windowMs:number|null;idleSince?:number;
  /** Commands that ended past the window: the model is not woken for them; they go out with the report. */
  late:string[];
  /** How the background commands ended, as told to the model. */
  told?:string;finish(end:RunEnd):void;
  /** The model and effort it started with (model null: Antigravity's default, until ACP names it). */
  model:string|null;effort:string|null}
/** Heads the words a run ended before reading, at the start of the worker's next run. */
const CARRIED_NOTE=NOTE_AGY_CARRIED;

/** How long a report waits for background commands, from the oldest one's start: Claude workers' cap. Mutable for tests only. */
export const agyBackgroundHold={maxMs:MONITOR_HOLD_MS};
const lateReport=(r:Readonly<WorkerLedgerRecord>,ended:readonly string[],stopped=false)=>workerLateNote({id:r.id,name:r.name,group:r.group,task:r.instructions},ended.join('\n'),true,stopped);
/** How much of each command's status file a late note carries: the file goes with its run, so the note names no path. */
const LATE_TAIL=8_000;
const AGY_WORKER_EFFORTS=['low','medium','high','xhigh'];
/**
 * The model and effort an Antigravity worker starts with: the bot's choice for its workers (`workerChoice`), else the
 * head's own (as before there was a choice). An effort Antigravity does not take falls back to the head's. A model id
 * that names its level (gemini-4-neon-low) runs at that level whatever effort is beside it (`effortForModel`), so the
 * effort returned is the one it runs with. A Codex worker of this head keeps the head's config (its engine has its own choices).
 */
export function agyWorkerModelEffort(config:Pick<AgyConfig,'model'|'effort'|'workerChoice'>,engine:'agy'|'codex'='agy'):{model:string|null;effort:string|null}{
  const head={model:config.model??null,effort:config.effort??null};
  if(engine!=='agy')return head;
  let choice:{model?:string|null;effort?:string|null}={};
  try{choice=config.workerChoice?.()??{};}catch{choice={};}
  const model=workerModelOrHead(typeof choice.model === 'string' ? choice.model.trim() || null : null, head.model);
  // "Same as head" is the effort the head runs with (its own model's level when its id names one).
  const effort=typeof choice.effort==='string'&&AGY_WORKER_EFFORTS.includes(choice.effort)?choice.effort:effortForModel('agy',head.model,head.effort);
  return {model,effort:effortForModel('agy',model,effort)};
}

/** Antigravity's WorkerAdapter: one ACP process per run, ended (and its process group checked) when the run ends. */
export class AgyAcpAdapter implements WorkerAdapter {
  get kind(){return this.engine === 'codex' ? 'codex-thread' as const : 'agy-acp' as const;}
  get engine(){return this.config.workerEngine ?? 'agy';}
  /** Words go into a run at its next tool result (AgyAcpHead.offerInsert); what it ends before reading opens its next run. */
  readonly steersRunning=true;
  /** ACP loads a saved conversation in a new process (session/load; a Codex worker: thread/resume). */
  readonly resumesAfterRestart=true;
  private runs=new Map<string,AgyRun>();
  /** Per worker: words its last run ended before reading. */
  private carried=new Map<string,string[]>();
  private readonly defaults: () => { model: string | null; effort: string | null };
  private startTime:(pid:number)=>string|null;
  private sink?:(item:HeadItem)=>void;
  /** The effort the last worker run started with (undefined: none yet). */
  private lastEffort:string|null|undefined;
  /** The model the last worker run started with (null: Antigravity's default; undefined: none yet). */
  private lastModel:string|null|undefined;
  /** app_notify_owner from a worker's run (its core's `notifyOwner`, set by the facade once the core exists). */
  notify?:(id:string,args:Record<string,unknown>)=>unknown;
  /** app_wait from a worker's run (its core's `registerWait`; `ask`: the engine did not ask the user itself). */
  wait?:(id:string,args:Record<string,unknown>,ask:boolean,tool?:"app_progress")=>Promise<unknown>;
  /** Where a background command's late end goes (the core; set by the facade once it exists). */
  host?:LateHost;
  private closed=false;
  /** Per worker: ends handed to its core and not taken yet. */
  private owed=new Map<string,Set<string>>();
  /** Tells the core what it would lose if the app went away now: what its run under way watches, and what is not taken yet. */
  private watch(id:string){
    const run=this.runs.get(id),live=run&&!run.ended&&run.windowMs!==null?run:undefined;
    const running=live?.head?.backgroundCommands?.running().map(c=>c.command.slice(0,200))??[];
    const ended=[...live?.late??[],...this.owed.get(id)??[]];
    this.host?.watching(id,running.length||ended.length?{running,ended}:null);
  }
  /** Ends that no report of its run can carry: to the owner, kept in the record until taken. */
  private handOn(record:Readonly<WorkerLedgerRecord>,ended:string[]){
    const host=this.host;
    if(!ended.length||!host){this.watch(record.id);return;}
    const text=ended.join('\n'),owed=this.owed.get(record.id)??new Set<string>();
    this.owed.set(record.id,owed.add(text));
    this.watch(record.id);
    handLate(host,record.id,stopped=>lateReport(record,[text],stopped),undefined,()=>this.closed,()=>{owed.delete(text);this.watch(record.id);});
  }
  /**
   * `processStartTime`: a process's start time (identity); a replay maps its recorded processes. `item`: the head's item
   * sink, told a worker's conversation once ACP names it (after the run's opening items, which had none).
   */
  constructor(private config:AgyConfig,private factory:(c:AgyConfig,h:WorkerHeadHandlers)=>AgyWorkerHead,
    options:{processStartTime?(pid:number):string|null;item?(item:HeadItem):void;defaults?:()=>{model:string|null;effort:string|null}}={}){
    if(!config.acpHome)throw new Error('Worker profile required.');
    this.startTime=options.processStartTime??processStartTime;
    this.sink=options.item;
    this.defaults=options.defaults??(()=>agyWorkerModelEffort(config,this.engine));
  }
  resolveModel(args: HandoffArgs, raw: string, isAdvertised: AdvertisedModel) {
    let catalog: ReturnType<typeof readCodexModels> | undefined;
    return resolveHandoffModel(args, raw, input => {
      const id = input.trim();
      if (this.engine !== "codex" || isAdvertised(id)) return { model: id };
      // A full GPT id was always accepted here, even with a stale local cache.
      if (/^gpt-[a-z0-9.-]+$/.test(id)) return resolveCodexModel(id, null);
      if (catalog === undefined) catalog = readCodexModels();
      return resolveCodexModel(id, catalog);
    });
  }

  /** An Antigravity coordinator's workers run over ACP; agy-worker-router.ts decides which engines may. */
  prepare(request:HandoffRequest){
    const engine=this.engine;
    if(request.args.engine!==undefined && request.args.engine!==engine)throw new Error('Worker provider does not match this adapter.');
    const rawModel=request.args.model;
    const engineData:{model?:string;effort?:string}={};
    let effort=request.args.effort;
    if(typeof rawModel==='string' && rawModel.trim()){
      const resolved=this.resolveModel(request.args,rawModel,request.isAdvertisedModel ?? (()=>request.advertisedModel === true));
      if('error' in resolved)throw new Error(resolved.error);
      engineData.model=resolved.model;
      effort=resolved.effort;
    }
    const rawEffort=typeof effort==='string'?effort.trim():'';
    if(rawEffort&&!AGY_WORKER_EFFORTS.includes(rawEffort))throw new Error(`Unsupported ${engine==='codex'?'Codex':'Antigravity'} worker effort: ${rawEffort}. Choose low, medium, high, or xhigh.`);
    if(rawEffort)engineData.effort=rawEffort;
    return {engine:engine as 'agy'|'codex',...(Object.keys(engineData).length?{engineData}:{})};
  }
  private handoffOverride(record?:Readonly<WorkerLedgerRecord>):{model:string|null;effort:string|null}{
    const data=record?.engineData;
    const model=typeof data?.model==='string'&&data.model.trim()?data.model.trim():null;
    const effort=typeof data?.effort==='string'&&AGY_WORKER_EFFORTS.includes(data.effort)?data.effort:null;
    return {model,effort};
  }
  start(record:Readonly<WorkerLedgerRecord>,words:string,handle:RunHandle){
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(record.id)) throw new Error('Invalid worker profile identity.');
    const workerEngine=record.engine==='codex'?'codex':'agy';
    const base=this.defaults();
    const over=this.handoffOverride(record);
    const chosen=this.runsOn(workerEngine,over.model??base.model,over.effort??base.effort);
    const live:AgyRun={windowMs:null,late:[],record,handle,approvals:new Map(),sawText:false,ended:false,
      offered:new Map(),model:chosen.model,effort:chosen.effort,turn:true,text:'',closed:false,finish:()=>{}};
    this.runs.set(record.id,live);
    const current=()=>this.runs.get(record.id)===live&&!live.ended;
    const end=(end:RunEnd)=>{if(!current())return;live.ended=true;live.approvals.clear();clearTimeout(live.limit);
      // Ends the model was not woken for, and (the process gone) commands that never finished.
      const lost=end.how==='exited'&&live.windowMs!==null?live.head?.backgroundCommands?.running()??[]:[];
      // Its own app_wait parks this report and the wake drops it: what ended goes to the owner after the wait.
      const waits=end.how==='normal'&&!!record.wait&&record.wait.run===record.run;
      if(!waits&&(live.late.length||lost.length)){
        const note=[live.late.length?lateReport(record,live.late):null,lost.length?neverFinishedNote(lost.map(c=>c.command.slice(0,200))):null].filter(Boolean).join('\n\n');
        const last=end.finalText??live.text;
        end=end.how==='normal'?{...end,finalText:last?`${note}\n\nIts last report:\n${last}`:note}:{...end,error:`${end.error??''}\n\n${note}`.trim()};
        live.late=[];
      }
      if(waits)this.handOn(record,live.late.splice(0));else this.watch(record.id);
      // Unread words go to its next run (a stopped run's go nowhere: stop() ends it without this).
      if(live.offered.size){this.carried.set(record.id,[...this.carried.get(record.id)??[],...live.offered.values()]);live.offered.clear();}
      if(record.conversationId&&!live.opened&&(end.how==='exited'||end.how==='error'))end={...end,unopened:true};
      handle.emit({type:'end',end});};
    live.finish=end;
    // An earlier run's waiting line (events after Stop are dropped); a row without one does not change.
    handle.emit({type:'waitingOn',on:null});
    const carried=[...this.unread(record),...this.carried.get(record.id)??[]];this.carried.delete(record.id);
    if(carried.length)words=`${CARRIED_NOTE}\n${carried.join('\n\n')}\n\n${words}`;
    this.lastEffort=chosen.effort;this.lastModel=chosen.model;
    const notify=this.notify, wait=this.wait;
    // Its mode is read now, not taken from the coordinator's start: a change in Settings reaches the next worker (agy-worker-policy.ts).
    // Its run_command answers "still running in background" 10 s inside its model's cache window (a bad source: no window).
    let windowMs:number|null=null;try{windowMs=this.config.cacheWindowMs?.(workerEngine,chosen.model)??null;}catch{windowMs=null;}
    live.windowMs=windowMs!==null&&Number.isFinite(windowMs)&&windowMs>0?windowMs:null;
    const env={...this.config.env,[MARK_ENV]:workerMark(record.id)};
    const config:AgyConfig={...this.config,env,worker:true,workerEngine,model:chosen.model,effort:chosen.effort,bypassPermissions:agyWorkerBypass(this.config),
      commandWaitMs:agyCommandWaitMs(windowMs),
      extraTools: record.startedBy ? [] : this.config.extraTools,
      // Its one app tool: a note to its owner, only from this run while it is under way.
      ...(notify?{workerNotify:(args:Record<string,unknown>)=>{if(!current())throw new Error("This worker's run is not under way: say it in your final report instead.");return notify(record.id,args);}}:{}),
      // Its wait for a long job (not a plugin's worker). `ask`: its head could not ask (Codex's dynamic tool), so the app does.
      ...(wait&&!record.startedBy?{workerWait:async(args:Record<string,unknown>,ask?:boolean,tool?:"app_progress")=>{
        if(!current())throw new Error("This worker's run is not under way. Nothing is waiting.");return wait(record.id,args,ask===true,tool);}}:{}),
      processStarted:pid=>{
      // A process the app cannot identify could outlive it unseen: refused (the head then stops it).
      if(!current())throw Error('Stale worker process registration.');
      const started=this.startTime(pid);if(!started)throw Error('Cannot record worker process identity.');
      this.config.processStarted?.(pid);handle.emit({type:'process',pid,started});
    },acpHome:join(this.config.acpHome!,'workers',record.id),sessionId:record.conversationId||randomUUID(),resume:!!record.conversationId,systemPrompt:this.workerPolicy()};
    try{
      live.head=this.factory(config,{onItem:item=>{if(current())this.item(record,live,item,end);},
        onExit: exit => {
          const fallback = workerEngine === 'codex'
            ? `Codex exited (code ${exit.code ?? 'none'}, signal ${exit.signal ?? 'none'}) before a result.`
            : 'ACP worker exited before a result.';
          end({ how: exit.expected ? 'cancelled' : 'exited', finalText: null, error: exit.reason || exit.stderr || fallback, detail: 'exit' });
        }});
      live.head.backgroundCommands?.onEnd(()=>{
        if(!current()||!live.held)return;
        if(live.turn)this.arm(live);
        else if(!this.goesOn(live))end({how:'normal',finalText:this.stoppedNote(live),error:null,detail:'background'});
      });
      if(workerEngine === "agy") agyWorkerStarting(live.head.config?.acpHome ?? config.acpHome!, record.id);
      live.head.start();live.head.send(words,randomUUID());
    }catch(error){
      live.ended=true;void this.terminate(record).catch(()=>false);
      throw error;
    }
  }
  private workerPolicy(): string {
    const rules = this.config.rules?.();
    return this.config.workerInstructionsFor
      ? this.config.workerInstructionsFor({ rules })
      : composeAgyWorkerStandalone({ cwd: this.config.cwd, baseInstructions: this.config.workerInstructions, rules });
  }
  /** Words into the run under way, read at its next tool result; false: it cannot take them now (the core answers busy). */
  steer(record:Readonly<WorkerLedgerRecord>,words:string):boolean{
    const live=this.runs.get(record.id);
    if(!live||live.ended||!live.head?.offerInsert)return false;
    // Held with no turn under way: the words are its next prompt, at once.
    if(live.held&&!live.turn){if(!this.prompt(live,words))live.offered.set(randomUUID(),words);return true;}
    const id=randomUUID();
    // Held, a turn that cannot take them now is followed by them.
    if(!live.head.offerInsert(id,words)&&!live.held)return false;
    live.offered.set(id,words);
    return true;
  }
  /** Whether its run under way can take words now. */
  canSteer(id:string):boolean{const live=this.runs.get(id);return !!live&&!live.ended&&!!live.head?.offerInsert;}
  /** The next prompt of a run held for its commands, in the same session. */
  private prompt(live:AgyRun,words:string):boolean{
    // Words wake it anyway: ends kept for its report go with them.
    if(live.late.length){words=`${workerEndedNote(live.late.join('\n'))}\n\n${words}`;live.late=[];}
    live.turn=true;live.sawText=false;live.closed=true;
    live.handle.emit({type:'waitingOn',on:null});live.handle.emit({type:'textBreak'});
    // False: its process is gone (onExit, after cleanup, ends the run): a caller holding the user's words keeps them in
    // `offered`, which that end carries into the next run.
    try{live.head!.send(words,randomUUID());return true;}catch{return false;}
  }
  /**
   * A turn ended normally (or a command ended with none under way). True: the run goes on, so nothing is cleaned up,
   * while run_command's commands run or the model has not been told how one ended.
   */
  private goesOn(live:AgyRun):boolean{
    const commands=live.head?.backgroundCommands;
    if(!commands)return false;
    const running=commands.running();
    if(running.some(c=>Date.now()-c.since>=agyBackgroundHold.maxMs))return false;
    const unread=live.offered.size&&(live.held||running.length);
    const ended=unread?[]:commands.takeEnded();
    if(!unread&&!running.length&&!ended.length)return false;
    live.held=true;this.arm(live);
    // Past its cache window the model is not woken: what ended goes to its owner with the report, once nothing runs.
    if(!unread&&(live.late.length||ended.length)&&live.windowMs!==null&&Date.now()-(live.idleSince??Date.now())>live.windowMs){
      live.late.push(...ended.map(c=>endedLines(`${JSON.stringify(c.command.slice(0,200))}: exit ${c.code??'unknown'}`,null,c.statusFile?outputTail(c.statusFile,LATE_TAIL):null)));
      if(!running.length){live.finish({how:'normal',finalText:null,error:null,detail:'background late'});return true;}
      this.watch(live.record.id);
      live.handle.emit({type:'textBreak'});
        live.handle.emit({type:'waitingOn',on:{kind:'command',title:running[0]!.command.slice(0,200),since:running[0]!.since,queued:0,...(running[0]!.file?{outputFile:running[0]!.file}:{})}});
      return true;
    }
    if(live.windowMs!==null&&running.length)this.watch(live.record.id);
    if(unread){
      const taken=[...live.offered];live.offered.clear();
      if(!this.prompt(live,taken.map(([,words])=>words).join('\n\n')))for(const [id,words] of taken)live.offered.set(id,words);
    }
    else if(ended.length){
      const list=ended.map(c=>`- ${JSON.stringify(c.command.slice(0,200))}: exit ${c.code??'unknown'}${c.statusFile?`, status file ${c.statusFile}`:''}`).join('\n');
      live.told=live.told?`${live.told}\n${list}`:list;
      this.prompt(live,running.length?agyCommandsGoOn(list,running.map(c=>`- ${JSON.stringify(c.command.slice(0,200))}: pid ${c.pid}`).join('\n')):agyCommandsEnded(list));
    }else{
      // What the turn said shows now, not when the next prompt starts.
      live.handle.emit({type:'textBreak'});
        live.handle.emit({type:'waitingOn',on:{kind:'command',title:running[0]!.command.slice(0,200),since:running[0]!.since,queued:0,...(running[0]!.file?{outputFile:running[0]!.file}:{})}});
    }
    return true;
  }
  /** The held report's limit, from the oldest command still running (as claude-workers.ts): armed again as that set changes. */
  private arm(live:AgyRun){
    clearTimeout(live.limit);
    const running=live.head?.backgroundCommands?.running()??[];
    if(!running.length)return;
    // A turn under way is let finish: goesOn then finds the limit passed.
    live.limit=setTimeout(()=>{if(!live.ended&&!live.turn)live.finish({how:'normal',finalText:this.stoppedNote(live),error:null,detail:'background limit'});},
      Math.max(0,Math.min(...running.map(c=>c.since))+agyBackgroundHold.maxMs-Date.now()));
    live.limit.unref?.();
  }
  /** The report of a run whose commands reached the limit: its last words, and what the app stops with it. */
  private stoppedNote(live:AgyRun):string|null{
    const running=live.head?.backgroundCommands?.running()??[];
    if(!running.length)return null;
    return `${live.text}\n\n(The app stopped this run's background command at its ${Math.round(agyBackgroundHold.maxMs/60_000)}-minute limit; it did not finish: ${running.map(c=>JSON.stringify(c.command.slice(0,200))).join(', ')})`.trim();
  }
  /** ACP's items as WorkerEvents (`current` checked). */
  private item(record:Readonly<WorkerLedgerRecord>,live:AgyRun,item:StreamItem|HeadItem,end:(end:RunEnd)=>void){
    const emit=(event:WorkerEvent)=>live.handle.emit(event);
    switch(item.kind){
      case 'inserted':live.offered.delete(item.id);return;
      case 'init':
        // A resumed worker must come back in its own conversation.
        if(record.conversationId&&record.conversationId!==item.sessionId)return end({how:'error',finalText:null,error:'Worker changed its saved conversation identity.',detail:'init'});
        live.opened=true;
        if(record.engineData.unread!==undefined)live.handle.setEngineData({unread:undefined});
        {const named=!record.conversationId;
        emit({type:'session',conversationId:item.sessionId});
        // A run on Antigravity's default model ("Same as head", no head model): ACP named it just now.
        if(item.model&&item.model!==live.model){live.model=item.model;this.sink?.({kind:'subagentRuntime',id:record.id,runtime:{engine:record.engine,reasoningEffort:live.effort},model:item.model});}
        // Its row (and so the agent registry) learns the agy session its usage is in: agy-session handle.sessionId.
        if(named)this.sink?.({kind:'subagentExecution',id:record.id,execution:{run:record.run,ownerSessionId:this.config.sessionId||record.ownerSessionId||null,threadId:item.sessionId,turnId:null}});
        return;}
      case 'delta':live.sawText=true;if(live.closed){live.text='';live.closed=false;}live.text+=item.text;return emit({type:'textDelta',text:item.text});
      case 'textBlock':live.closed=true;return emit({type:'textBreak'});
      case 'toolUse':live.closed=true;return emit({type:'toolUse',id:item.id,tool:item.tool,title:item.title,detail:item.detail,input:item.input});
      case 'toolResult':return emit({type:'toolResult',id:item.id,output:item.output,failed:item.failed});
      case 'usage':return emit({type:'usage',tokens:item.tokens,cost:item.totalCost});
      case 'request':{const {scope:_scope,...request}=item.request;return emit({type:'request',request});}
      case 'permission':{
        const nativeId=record.engine==='agy'?item.requestId.replace(/^acp:/,''):item.requestId;
        live.approvals.set(nativeId,structuredClone(item.input));
        return emit({type:'permission',nativeId,tool:item.tool,summary:item.summary,input:item.input,...(item.noAlways?{noAlways:true}:{})});
      }
      case 'permissionCancelled':{const nativeId=record.engine==='agy'?item.requestId.replace(/^acp:/,''):item.requestId;live.approvals.delete(nativeId);return emit({type:'permissionCancelled',nativeId});}
      case 'result':{
        // The report is the run's last text block (decision D1); a head that gave its words only here gets them as one block.
        if(!live.sawText&&item.text.trim()){live.text=item.text;emit({type:'textWhole',text:item.text,phase:null});}
        const how=item.how??(item.ok?'normal':'error');
        live.turn=false;live.idleSince=Date.now();
        if(how==='normal'&&this.goesOn(live))return;
        // Told how its commands ended and silent since (a refused tool): the older words must not stand alone.
        const silent=live.told&&!live.sawText&&!item.text.trim()?`${live.text}\n\n(The background command has ended since:\n${live.told})`.trim():null;
        return end({how,finalText:how!=='normal'?null:this.stoppedNote(live)??silent,error:how==='normal'?null:item.error||null,detail:item.subtype});
      }
    }
  }
  /** Whether `input` is exactly what this run's approval `nativeId` asked: an answer for other input is not its answer. */
  asks(id:string,run:number,nativeId:string,input:Record<string,unknown>):boolean {
    const live=this.runs.get(id),original=live?.approvals.get(nativeId);
    return !!live&&!!original&&!live.ended&&live.handle.run===run&&canonical(original)===canonical(input);
  }
  answer(record:Readonly<WorkerLedgerRecord>,nativeId:string,allow:boolean,input:Record<string,unknown>,message?:string){
    const live=this.runs.get(record.id),original=live?.approvals.get(nativeId);
    if(!live||!original||live.ended)return;
    live.approvals.delete(nativeId);
    // Always with the input it asked; an answer that came with other input refuses it.
    live.head?.answer(record.engine==='codex'?nativeId:`acp:${nativeId}`,allow&&canonical(original)===canonical(input),original,message);
  }
  async stop(record:Readonly<WorkerLedgerRecord>){
    const live=this.runs.get(record.id);
    if(live){live.ended=true;live.approvals.clear();clearTimeout(live.limit);
      // Ends already kept for its report are still handed on; what still runs ends with the stop.
      this.handOn(record,live.late.splice(0));
    }
    return {cleaned:await this.terminate(record)};
  }
  /** Its run ended: its process group is ended and checked before the report goes out. */
  async cleanup(record:Readonly<WorkerLedgerRecord>){return {cleaned:await this.terminate(record)};}
  /** Ends the head (kept when that fails, to try again) and checks its recorded processes are gone. */
  private async terminate(record:Readonly<WorkerLedgerRecord>):Promise<boolean> {
    const live=this.runs.get(record.id);
    // Gone only when the process layer confirms its tree ended (checked live, tried again after a failure) and no
    // recorded process lives on.
    if(live?.head&&!await endTree(live.head))return false;
    if(this.runs.get(record.id)!==live)return false;
    if(record.processes.length&&!this.gone(record.processes))return false;
    if(live?.head || record.processes.length) this.afterExit(record, live?.head);
    if(live)live.head=undefined;
    return true;
  }
  private afterExit(record:Readonly<WorkerLedgerRecord>, head?:AgyWorkerHead) {
    if (record.engine !== "agy") return;
    agyWorkerExited(head?.config?.acpHome ?? join(this.config.acpHome!, "workers", record.id), record.id);
  }
  /**
   * After an interruption or a failed cleanup. A head this app still holds is ended again; otherwise only proof that
   * every recorded process is gone releases it (none recorded is never assumed clean).
   */
  recover(record:Readonly<WorkerLedgerRecord>):RecoverResult|Promise<RecoverResult>{
    const blocked=():RecoverResult=>({state:'blocked',reason:record.cleanup==='failed'?CLEANUP_INCOMPLETE:CRASH_UNVERIFIED});
    if(this.runs.get(record.id)?.head)return this.terminate(record).then(cleaned=>cleaned?{state:'clean'}:blocked());
    if(!this.gone(record.processes))return blocked();
    this.afterExit(record);
    return {state:'clean'};
  }
  /** Words an earlier run had not read when a restart cut it (kept until its conversation is open again). */
  private unread(record:Readonly<WorkerLedgerRecord>):string[]{
    const unread=record.engineData.unread;
    return Array.isArray(unread)?unread.filter((words):words is string=>typeof words==='string'):[];
  }
  /** Words steered into the run and not read when the restart cuts it: its next start opens with them. */
  restartData(record:Readonly<WorkerLedgerRecord>):Record<string,unknown>{
    const unread=[...this.unread(record),...this.carried.get(record.id)??[],...this.runs.get(record.id)?.offered.values()??[]];
    return unread.length?{unread}:{};
  }
  private gone(processes:readonly ProcessIdentity[]):boolean {
    if(!processes.length)return false;
    return processes.every(({pid,started})=>{
      const current=this.startTime(pid);
      // The same process still runs, or another took its pid (the old group cannot coexist with a reused leader pid).
      if(current)return current!==started;
      return !groupAlive(pid);
    });
  }
  /** Whether it still holds a head of this worker that it could not end. */
  holds(id:string):boolean {return !!this.runs.get(id)?.head&&!!this.runs.get(id)?.ended;}
  /** The model and effort a worker runs with: its run's, else its handoff override over the default, else the last one started. */
  runtime(record?:Readonly<WorkerLedgerRecord>){
    const live=record&&this.runs.get(record.id);
    if(live)return {reasoningEffort:live.effort,model:live.model};
    const over=this.handoffOverride(record);
    const fallback=this.lastEffort!==undefined?{model:this.lastModel??null,effort:this.lastEffort}:this.defaults();
    const runs=this.runsOn(record?(record.engine==='codex'?'codex':'agy'):this.engine,over.model??fallback.model,over.effort??fallback.effort);
    return {reasoningEffort:runs.effort,model:runs.model};
  }
  /** The model and effort a run starts with: an Antigravity model id that names its level runs at it (`effortForModel`). */
  private runsOn(engine:'agy'|'codex',model:string|null,effort:string|null):{model:string|null;effort:string|null}{
    return {model,effort:engine==='agy'?effortForModel('agy',model,effort):effort};
  }
  async close(){
    this.closed=true;
    const results=await Promise.allSettled([...this.runs.values()].map(async live=>{
      live.ended=true;clearTimeout(live.limit);
      // WorkerCore collects adapter failures. Retain an unconfirmed head so the
      // facade can retry it through holds()/recover() before releasing the group.
      if(live.head && !await this.terminate(live.record))throw new Error(CLEANUP_INCOMPLETE);
    }));
    if(results.some(r=>r.status==='rejected'))throw new Error(CLEANUP_INCOMPLETE);
  }
}

/**
 * The Antigravity coordinator's workers: a WorkerCore with the ACP adapter, reports handed to the head's queue
 * (`report`, checkpoint policy: the head calls beginReport / finishReport around the turn that shows one).
 * Dormant until live validation (agy-capabilities.ts). No production gate is lifted by it.
 */
export class AgyWorkers {
  readonly core:WorkerCore;
  private adapter:AgyAcpAdapter;
  /**
   * `core`: the member's (the bot's worker ledger and projections), which lists only this conversation's workers.
   * `restartedAt`: an explicit restart's time; what it cut, and the reports owed, wait for `resumeRestarted`.
   */
  constructor(config:AgyConfig,emit:(i:HeadItem)=>void,report:(id:string,text:string,run:number)=>void,
    factory:(c:AgyConfig,h:HeadHandlers)=>AgyWorkerHead,core?:WorkerCoreFactory,private restartedAt?:number){
    this.adapter=new AgyAcpAdapter(config,factory,{item:emit});
    const acpHome=config.acpHome!;
    // ACP names a new conversation at its start (config.sessionId changes once): the journal always carries the current one.
    const store:WorkerStore={
      load:()=>new AgyLegacyStore(acpHome,config.sessionId,{resume:!!config.resume}).load(),
      save:records=>new AgyLegacyStore(acpHome,config.sessionId).save(records),
    };
    const options:WorkerCoreOptions={store,sink:{item:emit},adapters:[this.adapter],ownerSessionId:()=>config.sessionId,pendingSignal:true,log:()=>undefined,
      port:{ack:'checkpoint',deliver:(r,text)=>{report(r.id,text,r.run);return 'queued';}}};
    this.core=core?.({...options,sessionScoped:true},{agy:{acpHome,sessionId:config.sessionId}})??new WorkerCore(options);
    this.adapter.wait=(id,args,ask,tool)=>tool?this.core.registerProgress(id,args,{ask}):this.core.registerWait(id,args,{ask});
    this.adapter.host=this.core;
    this.adapter.notify=(id,args)=>({...this.core.notifyOwner(id,args),message:'Sent to your owner. Keep working; an answer, if any, reaches this run at your next tool call.'});
    if(restartedAt===undefined)this.core.redeliver();
  }
  /** The coordinator's conversation is open: the workers the restart cut go on in theirs, once. */
  async resumeRestarted():Promise<void>{
    const since=this.restartedAt;this.restartedAt=undefined;
    if(since!==undefined)await this.core.resumeInterrupted(since);
  }
  /** A report is being shown in a turn under way: whether the coordinator has read it is not known until that turn ends. */
  get showingReport():boolean{return this.core.hostedLive.some(id=>this.core.get(id)?.report.state==='dispatching');}
  get hostedLive(){return this.core.hostedLive;}
  get completionDependencies(){return this.core.completionDependencies;}
  /** Workers whose processes are at work, being cleaned up, or failed to be. */
  get running(){return this.core.all().filter(r=>r.status==='running'||r.cleanup).map(r=>r.id);}
  /** Its workers, provider-neutral (workers.ts). */
  list():WorkerInfo[]{return this.core.listWorkers();}
  /** A follow-up from the app (workers.ts `sendToWorker`): an idle worker's next run; a busy ACP worker takes no steering. */
  continueTask(id:string,text:string){return this.core.sendToWorker(id,text);}
  /** Stops one worker and its tools (the sub-bot hand-off: a busy ACP worker cannot be messaged). False: no such worker, or not at work. */
  async cancelTask(id:string,waitNote?:string):Promise<boolean>{
    if(!await this.core.stopWorker(id,waitNote))return false;
    if(this.core.get(id)?.cleanup==='failed')throw new Error(CLEANUP_INCOMPLETE);
    return true;
  }
  cancelManaged(id: string): Promise<boolean> { return this.core.cancelManaged(id); }
  /** workers.ts `setWorkerOwner`. */
  setOwner(id:string,owner:WorkerOwner|null):WorkerOwnerResult{return this.core.setWorkerOwner(id,owner);}
  /** The coordinator's app tools (agy-mcp.ts). A call on an existing task names its engine (if at all) and current run. */
  async tool(name:string,args:Record<string,unknown>):Promise<any>{
    if(name==='app_handoff'){const route=this.core.route(args);return this.core.handoff(route.kind,route.args);}
    const r=this.core.get(String(args.task_id));if(!r)throw new Error('Unknown task_id.');
    if(r.owner)throw new Error(movedTaskError(r.owner.name));
    if(args.engine!==undefined&&args.engine!==r.engine)throw new Error('Worker engine identity cannot change on continuation.');
    if(args.run!==r.run)throw new Error('Stale or missing worker run identity.');
    switch(name){
      case 'app_reconcile_report':return this.core.reconcile(args);
      case 'app_task_checkpoint':return this.core.checkpoint(args);
      case 'app_cancel_task':{const {status}=await this.core.cancel(r.id,r.run);return {task_id:r.id,run:r.run,status:status==='done'?wireStatus(status):status};}
      case 'app_send_message':{
        // A run under way takes the words at its next tool call (AgyAcpAdapter.steer).
        if(r.cleanup==='pending'||(r.adapter==='agy-acp'&&r.status==='running'&&!this.adapter.canSteer(r.id)))throw new Error(BUSY);
        const sent=await this.core.message(args);return {accepted:true,task_id:sent.task_id,run:sent.run};
      }
    }
    throw new Error('Unsupported worker tool.');
  }
  beginReport(id: string, run: number): boolean { return this.core.beginReport(id, run); }
  canReport(id: string, run: number) { return this.core.canReport({ id, run }); }
  beginReportBatch(id: string, run: number, queued: ReadonlyMap<string, number>) {
    return this.core.beginReportBatch({ id, run }, queued);
  }
  /** Delivery is not acceptance: a report turn that made no decision shows the report once more, then leaves it unresolved. */
  finishReport(id:string,run:number,completed:boolean){this.core.finishReport(id,run,completed);}
  /** An approval card's answer. One whose input is not exactly what was asked is not this approval's: its card stays. */
  answer(id:string,allow:boolean,input:Record<string,unknown>,message?:string):boolean{
    const match=/^worker:([^:]+):(\d+):(.+)$/.exec(id);
    if(match && this.core.get(match[1]!)?.adapter !== 'agy-acp')return this.core.answer(id,allow,input,message);
    return !!match&&this.adapter.asks(match[1]!,Number(match[2]),match[3]!,input)&&this.core.answer(id,allow,input,message);
  }
  /** Stops every worker at work and ends failed cleanups again; throws while one's processes may still be alive. */
  async cancel(){
    await Promise.allSettled(this.core.all().map(r=>r.status==='running'?this.core.stopWorker(r.id):r.cleanup==='failed'?this.core.cancel(r.id):undefined));
    if(this.running.length)throw new Error('Worker cleanup incomplete; live or recovery dependencies retained.');
  }
  /**
   * The app is quitting: runs under way are interrupted (never replayed). Throws when a worker's processes may outlive
   * it (a crash this app could not verify, a cleanup that failed): the head reports its cleanup incomplete.
   */
  async close(){
    const unverified=new Set(this.core.all().filter(r=>r.recovery==='required'||r.cleanup==='failed').map(r=>r.id));
    await this.core.close();
    // Runs it ended just now are checked at the next start; here, whatever was unverified already or could not be ended.
    const checks=await Promise.all(this.core.all()
      .filter(r=>unverified.has(r.id)||(r.adapter===this.adapter.kind&&r.cleanup==='failed')||this.adapter.holds(r.id))
      .map(r=>this.adapter.recover(r)));
    if(checks.some(c=>c.state==='blocked'))throw new Error('Worker cleanup incomplete; live or recovery dependencies retained.');
  }
}

/** Antigravity's workers as a WorkerHost (workers.ts). A busy ACP worker takes no words until it reports. */
export function agyWorkerHost(workers:()=>AgyWorkers|undefined):WorkerHost{
  return {
    workerHostKind:'agy-acp',steersRunning:false,
    listWorkers:()=>workers()?.list()??[],
    sendToWorker:(id,text):WorkerSendResult|Promise<WorkerSendResult>=>workers()?.continueTask(id,text)??{ok:false,reason:'This Antigravity head has no workers.'},
    stopWorker:async(id,waitNote)=>(await workers()?.cancelTask(id,waitNote))??false,
    cancelManaged:async id=>(await workers()?.cancelManaged(id))??false,
    setWorkerOwner:(id,owner)=>workers()?.setOwner(id,owner)??{ok:false,reason:'This Antigravity head has no workers.'},
    answer:(id,allow,input,message)=>workers()?.answer(id,allow,input,message)??false,
    close:async()=>{await workers()?.close();},
  };
}
