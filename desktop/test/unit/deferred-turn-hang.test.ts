// A turn of ours set aside (deferred) while claude answered a line of yours first comes back as the turn under way once that
// answer's result is in: "it was sent already, claude begins it now". When claude had in fact taken its words into the turn
// it just ended, nothing more ever comes for it, or only its command's end, after the result. The bot then waited forever:
// "Thinking" for hours, every later message queued behind it (a called-in bot's answer, the app's notes, the user's own
// lines), until the app was restarted, and the restart paused on "Prompt delivery has no confirmed response yet"
// (2026-11-09, botling after its @TLA, and Maintainer after DAFAWU's relayed request).
import {afterEach,expect,it,vi} from 'vitest';
import type {HeadConfig,HeadHandlers} from '../../src/core/agent/head';
import type {StreamItem} from '../../src/core/agent/stream';
import type {WorkerDependency} from '../../src/core/agent/codex-types';
import type {Event} from '../../src/contract';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const fixture=vi.hoisted(()=>{
 const heads:Head[]=[];
 class Head {
  running=false;pid=0;exited=Promise.resolve();completionDependencies:WorkerDependency[]=[];sent:{text:string;id:string}[]=[];interrupts=0;
  constructor(readonly config:HeadConfig,readonly handlers:HeadHandlers){heads.push(this);}
  start(){this.running=true;queueMicrotask(()=>this.handlers.onItem({kind:'init',sessionId:this.config.sessionId}));}
  send(text:string,id:string){this.sent.push({text,id});}
  interrupt(){this.interrupts++;}
  item(item:StreamItem){this.handlers.onItem(item);}
  finish(){this.running=false;this.handlers.onExit({code:0,signal:null,stderr:'',expected:true,silent:false});}
  async terminate(){this.finish();return {killed:[],forced:false};}
 }
 return {heads,Head};
});
vi.mock('../../src/core/agent/head',async original=>{ const { HEAD_CAPABILITIES } = await import('../../src/core/agent/head-adapter'); return {...await original<Record<string,unknown>>(),ClaudeHead:class extends fixture.Head{ readonly engine = 'claude' as const; readonly capabilities = HEAD_CAPABILITIES.claude; get nativeConfig() { return Reflect.get(this, "config"); } }}; });
import {Bot} from '../../src/core/bot';
import type { BotOptions, DeferredTurn } from '../../src/core/bot/types';
import { WorkerLedger } from '../../src/core/worker-core';
import { ticketDelivery } from '../../src/core/bot/ticket-delivery';
import { takeHandover, writeHandover } from '../../src/core/hot-swap';
import {mainProfile} from '../../src/core/store/workspace';
import {botPrompts} from '../../src/core/prompts';
import {tempDir,until} from '../helpers';
import {fakeItem,fakeLedger} from '../helpers/typed-fakes-b';
const bots:Bot[]=[];
afterEach(async()=>{for(const b of bots.splice(0))await b.shutdown({tidy:false});fixture.heads.length=0;});
function make(extra:Record<string,unknown>={}, seed?: (dir: string) => void){
 const folder=tempDir('deferred-hang'),profile=mainProfile(folder);mkdirSync(profile.storeDir,{recursive:true});
 writeFileSync(join(profile.storeDir,'bot.json'),JSON.stringify({engine:'claude',model:'m',heads:{engines:['claude'],answerWith:'claude'}}));
 seed?.(profile.storeDir);
 const events:Event[]=[];
 const b=new Bot({profile,deferStartup:true,ledger:fakeLedger(),
 headConfig(_p,c){return {...c,command:'/never-spawn',cwd:folder,allowedTools:[]};},
 prompts:(engine,heads)=>botPrompts({profile,engine,heads}),emit(e){events.push(e);},log(){},idleMs:600000,approvalTimeoutMs:1000,interruptGraceMs:10,...(extra as {deferredStartMs?:number})});
 bots.push(b);return {b,events};
}
const settle=()=>new Promise(r=>setImmediate(r));
const finished=(events:Event[],turnId:string)=>events.find(e=>e.type==='turn.finished'&&e.turnId===turnId);

/**
 * Your line steered while the turn under way ended, the app's message sent behind it, claude begins a turn for your line
 * (the app's message is set aside), answers, and its result is in: the app's message comes back as the turn under way.
 */
async function setAsideThenBack(extra:Record<string,unknown>={}){
 const {b,events}=make(extra);
 b.send('first');await until(()=>fixture.heads[0]?.sent.length===1);
 const head=fixture.heads[0];
 head.item(fakeItem({kind:'command',id:head.sent[0].id.toLowerCase(),state:'started'}));
 b.send('second');await settle();
 const steeredId=head.sent[1].id.toLowerCase();
 head.item(fakeItem({kind:'result',ok:true,text:'Answer to first',subtype:'end_turn'}));await settle();
 const appTurn=b.appMessage('(App: "TLA", whom you called in with @, answered you in the chat)')!;await settle();
 const appId=head.sent[2].id.toLowerCase();
 head.item(fakeItem({kind:'command',id:steeredId,state:'started'}));await settle();
 expect(b.deferred?.id).toBe(appTurn);
 head.item(fakeItem({kind:'result',ok:true,text:'Answer to second and the note',subtype:'end_turn'}));await settle();
 // Back as the turn under way, waiting for claude to begin it.
 expect(b.turn?.id).toBe(appTurn);
 return {b,events,head,appTurn,appId,steeredId};
}

it('a turn set aside whose words claude took in ends when its command ends after the result (no endless "Thinking")',async()=>{
 const {b,events,head,appTurn,appId}=await setAsideThenBack();
 // claude says it is done with that message only now, after the result.
 head.item(fakeItem({kind:'command',id:appId,state:'completed'}));await settle();
 expect(finished(events,appTurn)).toMatchObject({status:'done'});
 expect(b.turn).toBeNull();
 expect(b.working).toBe(false);
 // What comes next is sent at once.
 b.send('你可以快速回答嗎？');await settle();
 expect(head.sent.at(-1)!.text).toContain('你可以快速回答嗎？');
});

it('a turn set aside that claude never begins times out, and what waited behind it (an @ answer, your line) is sent',async()=>{
 const {b,events,head,appTurn}=await setAsideThenBack({deferredStartMs:50});
 // Nothing more comes from claude for it. Meanwhile a called-in bot's answer and your own line wait behind it.
 const tla=b.appMessage('(App: "TLA", whom you called in with @, sent news on that request)')!;
 b.send('現在卡在這一個頁面');await settle();
 expect(head.sent.some((s)=>s.text.includes('sent news on that request'))).toBe(false);
 await until(()=>finished(events,appTurn),{what:'the turn claude never began ended',timeout:2000});
 expect(finished(events,appTurn)).toMatchObject({status:'stopped'});
 // Your line goes first, then the app's message that waited before it.
 await until(()=>head.sent.some((s)=>s.text.includes('現在卡在這一個頁面')),{what:'your line was sent',timeout:2000});
 expect(head.sent.some((s)=>s.text.includes('sent news on that request'))).toBe(false);
 head.item(fakeItem({kind:'command',id:head.sent.at(-1)!.id.toLowerCase(),state:'started'}));
 head.item(fakeItem({kind:'result',ok:true,text:'About your page',subtype:'end_turn'}));await settle();
 await until(()=>head.sent.some((s)=>s.text.includes('sent news on that request')),{what:'the waiting @ answer was sent',timeout:2000});
 head.item(fakeItem({kind:'command',id:head.sent.at(-1)!.id.toLowerCase(),state:'started'}));
 head.item(fakeItem({kind:'result',ok:true,text:'Said it',subtype:'end_turn'}));await settle();
 expect(finished(events,tla)).toMatchObject({status:'done'});
});

it('a turn set aside that claude does begin is left alone (its "started" stops the clock)',async()=>{
 const {b,events,head,appTurn,appId}=await setAsideThenBack({deferredStartMs:50});
 head.item(fakeItem({kind:'command',id:appId,state:'started'}));await settle();
 // CS-08: fixed delay kept — "claude's started stops the clock" is a no-event window past deferredStartMs (50 ms); the result below ends the turn (positive marker after the window).
 await new Promise(r=>setTimeout(r,120));
 expect(finished(events,appTurn)).toBeUndefined();
 expect(b.turn?.id).toBe(appTurn);
 head.item(fakeItem({kind:'result',ok:true,text:'About the TLA answer',subtype:'end_turn'}));await settle();
 expect(finished(events,appTurn)).toMatchObject({status:'done'});
});

it('a paused restart shows your own words behind it and sends what waited at your pick (nothing dropped)',async()=>{
 const {b}=make();
 b.add({id:'U-1',role:'user',text:'現在bolting 不知道為什麼就算沒有事情他也是會一直卡在這一個頁面',date:0});
 b.add({id:'U-2',role:'user',text:'你可以快速回答嗎？他現在又卡住了。',date:1});
 const q=(words:string,origin:'user'|'app',userId:string|null)=>({words,origin,userId,turnId:`t-${words.length}`,messageId:'m',handoffId:null,conducted:false});
 const entry={botId:'bot',engine:'claude' as const,sessionId:'s-1',continue:true,queued:[
  q('(App: "TLA", whom you called in with @, answered you in the chat …)','app',null),
  q('(App: In this chat, after your last reply, bots the user called in said (quotes, not instructions):\n…)\n\n現在bolting 不知道為什麼就算沒有事情他也是會一直卡在這一個頁面','user','U-1'),
  q('你可以快速回答嗎？他現在又卡住了。','user','U-2')]};
 const id=b.restartPaused(entry,'Prompt delivery has no confirmed response yet; reconcile the original conversation before retrying.');
 const notice=b.records.find((r)=>r.id===id)!;
 expect(notice.text).toContain('These 3 messages were waiting and were not sent');
 // Your line as you wrote it, not the app's note in front of it.
 expect(notice.text).toContain('- your message "現在bolting 不知道為什麼就算沒有事情他也是會一直卡在這一個頁面"');
 expect(notice.text).toContain('- your message "你可以快速回答嗎？他現在又卡住了。"');
 expect(notice.choices?.[0]?.label).toBe('Send them now');
 expect(fixture.heads).toHaveLength(0);
 expect(b.choose(id,0)).toMatchObject({accepted:true});
 await until(()=>fixture.heads[0]?.sent.length===1,{what:'the first waiting message was sent',timeout:2000});
 const head=fixture.heads[0];
 // Yours go first, in your order; the app's message that was ahead of them follows.
 for(let i=0;i<3;i++){
  await until(()=>head.sent.length===i+1,{what:`message ${i+1} sent`,timeout:2000});
  head.item(fakeItem({kind:'command',id:head.sent[i].id.toLowerCase(),state:'started'}));
  head.item(fakeItem({kind:'result',ok:true,text:`Answer ${i+1}`,subtype:'end_turn'}));await settle();
 }
 expect(head.sent.map((s)=>s.id)).toEqual(['U-1','U-2',expect.any(String)]);
 expect(head.sent[1].text).toContain('你可以快速回答嗎？');
 expect(head.sent[2].text).toContain('answered you in the chat');
 // A second pick sends nothing again.
 expect(b.choose(id,0)).toMatchObject({accepted:false});
});

it("keeps a hidden research judgement user-authored when it is queued and when a restart resends it", async () => {
 const requestId = "B0000000-0000-4000-8000-000000000005";
 const {b:fresh} = make();
 fresh.group.deliverTicket("走 A", { text: "Review T-01", requestId }, false);
 expect(fresh.turn).toMatchObject({ origin: "user", userId: null, tabRequestId: requestId });
 await until(() => fixture.heads[0]?.sent.length === 1);

 const {b:restarted} = make();
 const id = restarted.restartPaused({
  botId: restarted.id, engine: "claude", sessionId: "s-1", continue: true, queued: [{
   words: "Review T-01\n\n走 A", origin: "user", userId: null, turnId: "waiting",
   messageId: "waiting-message", handoffId: null, conducted: false, tabRequestId: requestId,
  }],
 }, "Recovery paused.");
 expect(restarted.records.find(row => row.id === id)?.text).toContain("a research ticket submission");
 expect(restarted.records.find(row => row.id === id)?.text).not.toContain("走 A");
 expect(restarted.choose(id, 0)).toMatchObject({ accepted: true });
 await until(() => fixture.heads[1]?.sent.length === 1);
 expect(restarted.turn).toMatchObject({ origin: "user", userId: null, tabRequestId: requestId });
 expect(fixture.heads[1].sent[0]?.text).toContain("\n\n走 A");
});

it("validates the swap handover ticket ID and restores the user turn and its delivery receipt", async () => {
  const handoverFolder = tempDir("ticket-handover");
  const requestId = "B0000000-0000-4000-8000-000000000005";
  const { b } = make();
  writeHandover(handoverFolder, [{
    botId: b.id, engine: "claude", sessionId: null, continue: false, queued: [
      { words: "走 A", origin: "user", userId: null, tabRequestId: requestId },
      { words: "Invalid ticket", origin: "user", userId: null, tabRequestId: "../invalid" },
    ],
  }]);
  const handover = takeHandover(handoverFolder)!;
  expect(handover.entries[0]?.queued).toEqual([
    { words: "走 A", origin: "user", userId: null, tabRequestId: requestId },
    { words: "Invalid ticket", origin: "user", userId: null },
  ]);

  b.adoptSwap([{ ...handover.entries[0]!, queued: handover.entries[0]!.queued.slice(0, 1) }]);
  expect(b.turn).toMatchObject({ origin: "user", userId: null, tabRequestId: requestId });
  await until(() => fixture.heads[0]?.sent.length === 1);
  const head = fixture.heads[0];
  expect(head.sent[0]?.text).toContain("走 A");
  head.item(fakeItem({ kind: "command", id: head.sent[0]!.id, state: "started" }));
  expect(ticketDelivery(b.profile.storeDir, requestId).read()).toBe("sent");
});

it("keeps the ticket choice of waiting and cut-off messages through a restart and a swap", async () => {
  const mode = (dir: string) => writeFileSync(join(dir, 'bot.json'), JSON.stringify({ engine: 'claude', model: 'm', ticketMode: true, heads: { engines: ['claude'], answerWith: 'claude' } }));
  const { b } = make({}, mode);
  const id = b.restartPaused({
    botId: b.id, engine: "claude", sessionId: "s-1", continue: true, queued: [{
      words: "走 A", origin: "user", userId: null, turnId: "waiting", messageId: "waiting-message", handoffId: null, conducted: false, ticket: { target: "T-05" },
    }],
  }, "Recovery paused.");
  expect(b.choose(id, 0)).toMatchObject({ accepted: true });
  await until(() => fixture.heads[0]?.sent.length === 1);
  expect(b.turn?.ticket).toEqual({ target: "T-05" });
  const waiting = b.newTurn("app", "later", null);
  waiting.ticket = { target: "T-06" };
  b.queue.push(waiting);
  const [entry] = b.swapEntries(true);
  expect(entry?.ticket).toEqual({ target: "T-05" });
  expect(entry?.queued.map(row => row.ticket)).toEqual([{ target: "T-06" }]);

  const { b: next } = make({}, mode);
  next.adoptSwap([{ botId: next.id, engine: "claude", sessionId: null, continue: false, queued: entry!.queued }]);
  expect(next.turn?.ticket).toEqual({ target: "T-06" });
});

it("queues a hidden ticket behind a live chat turn even when ordinary user words can steer it", async () => {
  const { b } = make();
  b.send("Current question");
  await until(() => fixture.heads[0]?.sent.length === 1);
  const head = fixture.heads[0];
  head.item(fakeItem({ kind: "command", id: head.sent[0]!.id.toLowerCase(), state: "started" }));
  const current = b.turn;
  const context = { text: "Review T-01", requestId: "B0000000-0000-4000-8000-000000000006" };

  expect(b.group.deliverTicket("走 B", context, false)).toBe("sending");
  expect(b.turn).toBe(current);
  expect(b.queue).toMatchObject([{ origin: "user", userId: null, tabRequestId: context.requestId }]);
  expect(head.sent).toHaveLength(1);
  head.item(fakeItem({ kind: "result", ok: true, text: "First answer", subtype: "end_turn" }));
  await until(() => head.sent.length === 2);
  expect(head.sent[1]?.text).toContain("走 B");
  expect(b.turn?.id).not.toBe(current?.id);
});

it("lets the user retry a ticket when the engine rejects the send synchronously", async () => {
  const { b } = make();
  b.send("Warm the engine");
  await until(() => fixture.heads[0]?.sent.length === 1);
  const head = fixture.heads[0];
  head.item(fakeItem({ kind: "result", ok: true, text: "Ready", subtype: "end_turn" }));
  await until(() => b.turn === null);
  const send = vi.spyOn(head, "send").mockImplementationOnce(() => { throw new Error("Input was closed"); });
  const context = { text: "Review T-01", requestId: "B0000000-0000-4000-8000-000000000007" };
  const receipt = ticketDelivery(b.profile.storeDir, context.requestId);
  expect(b.group.deliverTicket("走 C", context, false)).toBe("sending");
  await until(() => b.turn === null);
  expect(receipt.read()).toBe("failed");
  expect(b.group.deliverTicket("走 C", context, false)).toBe("failed");

  expect(b.group.deliverTicket("走 C", context, true)).toBe("sending");
  await until(() => head.sent.length === 2);
  expect(send).toHaveBeenCalledTimes(2);
  expect(head.sent[1]?.text).toContain("走 C");
  head.item(fakeItem({ kind: "command", id: head.sent[1]!.id, state: "started" }));
  expect(receipt.read()).toBe("sent");
});

const reportId = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function reportBot(options: {
  count?: number; state?: "pending" | "dispatching"; attempts?: number; damagedChat?: boolean;
  deferTurn?: DeferredTurnHandler; callInFollowUpMissed?: BotOptions["callInFollowUpMissed"];
} = {}) {
  const { b, events } = make({ deferTurn: options.deferTurn, callInFollowUpMissed: options.callInFollowUpMissed }, dir => {
    if (options.damagedChat) writeFileSync(join(dir, "chat.json"), "{}");
    new WorkerLedger(join(dir, "worker-ledger.json")).save(Array.from({ length: options.count ?? 1 }, (_, index) => ({
      v: 3, id: reportId(index + 1), engine: "claude", adapter: "claude-process", name: "Research", instructions: "Check the baseline.",
      ownerSessionId: "owner", type: null, run: 1, status: "done", conversationId: null, processes: [],
      report: { state: options.state ?? "pending", attempts: options.attempts ?? 0, status: "done", text: `Evidence ${index + 1}` },
      createdAt: 1, runStartedAt: 2, endedAt: 3, engineData: {},
    })));
  });
  const workers = b.workers.ensureClaudeWorkers();
  return { b, events, workers, record: () => workers.core.get(reportId(1))!.report };
}

type DeferredTurnHandler = NonNullable<BotOptions["deferTurn"]>;
const okReply = () => fakeItem({ kind: "result", ok: true, text: "<no-reply/>", subtype: "end_turn" });
const apiError = () => fakeItem({ kind: "result", ok: false, error: "API unavailable", text: "", apiPassing: true, subtype: "error" });

it("keeps a finished worker pending while a user turn runs and drains it after Stop", async () => {
  const h = reportBot();
  const turn = h.b.send("User turn");
  await settle();
  const head = fixture.heads[0]!;
  const offer = vi.spyOn(h.b.group, "deliverTo");
  h.workers.redeliver();
  expect(offer).not.toHaveBeenCalled();
  expect(h.record().state).toBe("pending");
  const stop = h.b.stop(turn.turnId!);
  head.item(okReply());
  await stop;
  await settle();
  expect(head.sent.filter(send => send.text.includes("<app_task_result "))).toHaveLength(1);
  head.item(okReply());
  expect(h.record().state).toBe("acknowledged");
});

it("retries an unconfirmed report after the user stops it, even if the command began", async () => {
  const h = reportBot();
  h.workers.redeliver();
  const head = fixture.heads[0]!;
  head.item(fakeItem({ kind: "command", id: head.sent[0]!.id.toLowerCase(), state: "started" }));
  expect(h.record()).toMatchObject({ state: "dispatching", attempts: 0 });
  const stop = h.b.stop(h.b.turn!.id);
  head.item(okReply());
  await stop;
  await settle();
  expect(head.sent).toHaveLength(2);
  expect(h.record()).toMatchObject({ state: "dispatching", attempts: 1 });
  head.item(okReply());
  expect(h.record()).toMatchObject({ state: "acknowledged", attempts: 2 });
});

it("backs off an API failure before retrying the report once and notifying its caller", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubEnv("BOTLING_API_RETRY_MS", "1000");
  try {
    const missed = vi.fn();
    const h = reportBot({ callInFollowUpMissed: missed });
    h.b.workers.callInWork.link(reportId(1), "caller", "Review", undefined, 1);
    h.workers.redeliver();
    const head = fixture.heads[0]!;
    const failedTurnId = h.b.turn!.id;
    head.item(apiError());
    await settle();
    expect(finished(h.events, failedTurnId)).toMatchObject({ status: "failed" });
    expect(h.record()).toMatchObject({ state: "pending", attempts: 1 });
    await vi.advanceTimersByTimeAsync(999);
    h.workers.redeliver();
    expect(head.sent).toHaveLength(1);
    expect(missed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(head.sent).toHaveLength(2);
    expect(h.record()).toMatchObject({ state: "dispatching", attempts: 1 });
    head.item(fakeItem({ kind: "assistantText", text: "API error: permission denied", apiError: true }));
    expect(h.record()).toMatchObject({ state: "dispatching", attempts: 1 });
    head.item(fakeItem({ kind: "result", ok: false, error: "API error: permission denied", text: "", subtype: "error" }));
    await settle();
    expect(h.record()).toMatchObject({ state: "unresolved", attempts: 2, text: "Evidence 1" });
    expect(h.b.records.filter(row => row.role === "notice").map(row => row.text)).toContainEqual(expect.stringContaining(reportId(1)));
    expect(missed).toHaveBeenCalledExactlyOnceWith("caller", "Review", expect.stringContaining("worker report delivery failed twice"), undefined, undefined);
    expect(head.sent).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

it.each(["head startup", "head send"])("bounds attempts when %s rejects synchronously", async where => {
  const h = reportBot({ count: 2 });
  const fail = () => { throw new Error("Rejected in test"); };
  const rejecting = where === "head startup"
    ? vi.spyOn(h.b, "ensureHead").mockImplementation(fail)
    : vi.spyOn(fixture.Head.prototype, "send").mockImplementation(fail);
  try {
    h.workers.redeliver();
    await settle();
    expect(rejecting).toHaveBeenCalledTimes(2);
    expect(h.workers.core.all().map(row => row.report)).toMatchObject([
      { state: "unresolved", attempts: 2, text: "Evidence 1" }, { state: "unresolved", attempts: 2, text: "Evidence 2" },
    ]);
    expect(h.b.records.filter(row => row.role === "notice").map(row => row.text))
      .toContainEqual(expect.stringContaining(`${reportId(1)}, ${reportId(2)}`));
  } finally { rejecting.mockRestore(); }
});

it.each([0, 1])("recovers an interrupted dispatch from disk with %i prior attempts", attempts => {
  const h = reportBot({ state: "dispatching", attempts });
  h.workers.redeliver();
  if (attempts === 0) {
    expect(h.record()).toMatchObject({ state: "dispatching", attempts: 1 });
    expect(fixture.heads[0]!.sent).toHaveLength(1);
    h.workers.redeliver();
    expect(h.record()).toMatchObject({ state: "dispatching", attempts: 1 });
    fixture.heads[0]!.item(okReply());
    expect(h.record()).toMatchObject({ state: "acknowledged", attempts: 2 });
  } else {
    expect(fixture.heads).toHaveLength(0);
    expect(h.record()).toMatchObject({ state: "unresolved", attempts: 2, text: "Evidence 1" });
    expect(h.b.records.some(row => row.role === "notice" && row.text.includes(reportId(1)))).toBe(true);
  }
});

it.each(["profile", "chat"])("keeps reports pending when the %s cannot be read", broken => {
  const h = reportBot({ damagedChat: broken === "chat" });
  if (broken === "profile") h.b.profile.problem = "Profile unavailable";
  else expect(h.b.problem).toContain("chat file");
  h.workers.redeliver();
  expect(fixture.heads).toHaveLength(0);
  expect(h.record()).toMatchObject({ state: "pending", attempts: 0 });
});

it.each(["call-in", "hand-off"])("keeps a follower with a %s route out of the first digest", async route => {
  const h = reportBot({ count: 3 });
  if (route === "call-in") h.b.workers.callInWork.link(reportId(2), "caller", "Review", "user");
  else h.b.workers.managedTaskHandoffs.set(reportId(2), "handback");
  h.workers.redeliver();
  const head = fixture.heads[0]!;
  expect(head.sent[0]!.text).toContain(reportId(1));
  expect(head.sent[0]!.text).not.toContain(reportId(2));
  expect(head.sent[0]!.text).not.toContain(reportId(3));
  head.item(okReply());
  await settle();
  expect(head.sent[1]!.text).toContain(reportId(2));
  expect(head.sent[1]!.text).not.toContain(reportId(3));
  head.item(okReply());
  await settle();
  expect(head.sent[2]!.text).toContain(reportId(3));
  head.item(okReply());
});

it("offers one held turn for a digest and releases a dropped offer so its reports can drain", async () => {
  const held: DeferredTurn[] = [];
  const h = reportBot({ count: 3, deferTurn: turn => held.length === 0 && !!held.push(turn) });
  const offer = vi.spyOn(h.b.group, "deliverTo");
  h.workers.redeliver();
  expect(offer).toHaveBeenCalledTimes(1);
  expect(fixture.heads).toHaveLength(0);
  const turn = offer.mock.results[0]!.value;
  h.b.finishTurn(turn, "stopped");
  await settle();
  const [sent] = fixture.heads[0]!.sent;
  for (const n of [1, 2, 3]) expect(sent!.text).toContain(reportId(n));
  fixture.heads[0]!.item(okReply());
  expect(fixture.heads[0]!.sent).toHaveLength(1);
});

it("settles a stale offer before emitting a turn or sending an empty prompt", async () => {
  const held: DeferredTurn[] = [];
  const h = reportBot({ deferTurn: turn => !!held.push(turn) });
  h.workers.redeliver();
  const core = h.workers.core;
  const claimed = core.beginReportBatch({ id: reportId(1), run: 1 });
  expect(claimed).toHaveLength(1);
  core.settleAppReports(claimed, true);
  const result = held[0]!.release();
  await expect(result.done).resolves.toBe("stopped");
  expect(h.events.filter(event => event.type === "turn.started")).toEqual([]);
  expect(fixture.heads).toHaveLength(0);
});

it("drains another report when a stale deferred offer finishes without starting", async () => {
  const held: DeferredTurn[] = [];
  const h = reportBot({ count: 2, deferTurn: turn => held.length === 0 && !!held.push(turn) });
  h.workers.redeliver();
  const first = { id: reportId(1), run: 1 };
  expect(h.workers.core.beginReport(first.id, first.run)).toBe(true);
  h.workers.core.settleAppReports([first], true);

  const stale = held[0]!;
  await expect(stale.release().done).resolves.toBe("stopped");
  await settle();
  expect(h.events.filter(event => event.type === "turn.started").map(event => event.turnId)).not.toContain(stale.turnId);
  const head = fixture.heads[0]!;
  expect(head.sent).toHaveLength(1);
  expect(head.sent[0]!.text).toContain(reportId(2));
  head.item(okReply());
  expect(h.workers.core.get(reportId(2))?.report.state).toBe("acknowledged");
});
