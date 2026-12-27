import {expect,it,vi} from 'vitest';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import * as coreLog from '../../src/core/core-log';
import {RestartJournal,RESTART_FILE,RESTART_MAX_AGE_MS,restartPausedNotice,type RestartEntry} from '../../src/core/restart-continuation';
import {tempDir} from '../helpers';
const entry=(botId:string):RestartEntry=>({botId,engine:'claude',sessionId:'same-session',continue:true,queued:[]});
it('persists multiple original owners and claims each exactly once across boots',()=>{
 const dir=tempDir('restart-journal'),j=new RestartJournal(dir),send=vi.fn(),notice=vi.fn();
 j.prepare([entry('one'),{...entry('two'),engine:'codex',workers:[{id:'child',name:'Child',instructions:'Research only',run:7,thread:'original-child',wasActive:true,reportPending:false}]}]);j.ready();
 new RestartJournal(dir).recover(send,notice);new RestartJournal(dir).recover(send,notice);
 expect(send.mock.calls.map(([e])=>e.botId)).toEqual(['one','two']);
 expect(send.mock.calls[1][0].workers[0]).toMatchObject({id:'child',thread:'original-child',run:7,instructions:'Research only'});expect(notice).not.toHaveBeenCalled();
});
it('shutdown checkpoint removes completion-before-shutdown and cancellation',()=>{
 const dir=tempDir('restart-completed'),j=new RestartJournal(dir),send=vi.fn();
 j.prepare([entry('completed'),entry('cancelled'),entry('remaining')]);j.checkpoint([entry('remaining')]);j.ready();
 new RestartJournal(dir).recover(send,vi.fn());expect(send.mock.calls.map(([e])=>e.botId)).toEqual(['remaining']);
});
it('pending permission and incomplete shutdown are blocked without a prompt',()=>{
 const dir=tempDir('restart-permission'),j=new RestartJournal(dir),send=vi.fn(),notice=vi.fn();
 j.prepare([{...entry('permission'),blocked:'Permission pending'},entry('unfinished-shutdown')]);
 new RestartJournal(dir).recover(send,notice);expect(send).not.toHaveBeenCalled();expect(notice).toHaveBeenCalledTimes(2);
 const ready=new RestartJournal(tempDir('restart-permission-ready'));
 ready.prepare([{...entry('permission'),blocked:'Permission pending'},entry('allowed')]);
 ready.ready();
 notice.mockClear();
 ready.recover(send,notice);
 expect(send.mock.calls.map(([saved])=>saved.botId)).toEqual(['allowed']);
 expect(notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({botId:'permission'}),'Permission pending');
});
it('a crash after durable claim never retries delivery',()=>{
 const dir=tempDir('restart-claim'),j=new RestartJournal(dir);j.prepare([entry('one')]);j.ready();
 const file=join(dir,RESTART_FILE),v=JSON.parse(readFileSync(file,'utf8'));v.entries[0].state='claimed';writeFileSync(file,JSON.stringify(v));
 const send=vi.fn(),notice=vi.fn();new RestartJournal(dir).recover(send,notice);new RestartJournal(dir).recover(send,notice);
 expect(send).not.toHaveBeenCalled();expect(notice).toHaveBeenCalledOnce();expect(notice.mock.calls[0][1]).toContain('uncertain');
});
it('failed install cancels only its prepared intent',()=>{
 const j=new RestartJournal(tempDir('restart-cancel')),send=vi.fn();j.prepare([entry('one')]);j.cancel();j.recover(send,vi.fn());expect(send).not.toHaveBeenCalled();
});
it('preserves corrupt checkpoint data and refuses execution',()=>{
 const dir=tempDir('restart-corrupt'),file=join(dir,RESTART_FILE),raw=JSON.stringify({v:1,id:'restart',phase:'ready',entries:[{botId:'one',engine:'claude'}]});writeFileSync(file,raw);
 const send=vi.fn();expect(()=>new RestartJournal(dir).recover(send,vi.fn())).toThrow('unreadable');expect(send).not.toHaveBeenCalled();expect(readFileSync(file,'utf8')).toBe(raw);
});
it('a ready journal older than the max age is never resumed',()=>{
 const dir=tempDir('restart-stale'),j=new RestartJournal(dir);j.prepare([entry('one')]);j.ready();
 const file=join(dir,RESTART_FILE),v=JSON.parse(readFileSync(file,'utf8'));v.at=Date.now()-RESTART_MAX_AGE_MS-1000;writeFileSync(file,JSON.stringify(v));
 const send=vi.fn(),notice=vi.fn();new RestartJournal(dir).recover(send,notice);
 expect(send).not.toHaveBeenCalled();expect(notice).toHaveBeenCalledOnce();expect(notice.mock.calls[0][1]).toContain('too old');
});
it('a fresh ready journal is resumed',()=>{
 const dir=tempDir('restart-fresh'),j=new RestartJournal(dir);j.prepare([entry('one')]);j.ready();
 const send=vi.fn();new RestartJournal(dir).recover(send,vi.fn());expect(send).toHaveBeenCalledOnce();
});

it("claims before delivery and suppresses recovery reentered through another journal", () => {
  const dir = tempDir("restart-reentry");
  const journal = new RestartJournal(dir);
  journal.prepare([entry("one"), entry("two")]);
  journal.ready();
  const file = join(dir, RESTART_FILE);
  const nested = vi.fn();
  const notice = vi.fn();
  const deliver = vi.fn((current: RestartEntry) => {
    const checkpoint = JSON.parse(readFileSync(file, "utf8"));
    expect(checkpoint.entries.find((saved: RestartEntry) => saved.botId === current.botId)?.state).toBe("claimed");
    new RestartJournal(dir).recover(nested, notice);
  });
  journal.recover(deliver, notice);
  new RestartJournal(dir).recover(deliver, notice);
  expect(deliver.mock.calls.map(([saved]) => saved.botId)).toEqual(["one", "two"]);
  expect(nested).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
});

it("requires a confirmed provider turn for a Codex coordinator continuation", () => {
  const journal = new RestartJournal(tempDir("restart-provider-turn"));
  const codex = { ...entry("missing"), engine: "codex" as const, sessionStarted: true, turnId: "app-turn" };
  journal.prepare([codex, { ...codex, botId: "blank", providerTurnId: " " },
    { ...codex, botId: "missing-with-worker", workers: [{ id: "worker", name: "Worker", instructions: "Investigate", run: 1, wasActive: true, reportPending: false }] },
    { ...codex, botId: "confirmed", providerTurnId: "provider-turn" }]);
  journal.ready();
  const deliver = vi.fn<(saved: RestartEntry) => void>();
  const notice = vi.fn();
  journal.recover(deliver, notice);
  expect(deliver.mock.calls.map(([saved]) => saved.botId)).toEqual(["confirmed"]);
  expect(notice.mock.calls.map(([saved]) => saved.botId)).toEqual(["missing", "blank", "missing-with-worker"]);
});

it("blocks a continuation of an unstarted session in a ready journal", () => {
  const journal = new RestartJournal(tempDir("restart-unstarted"));
  journal.prepare([{ ...entry("one"), sessionStarted: false }]);
  journal.ready();
  const deliver = vi.fn();
  const notice = vi.fn();
  journal.recover(deliver, notice);
  expect(deliver).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ botId: "one" }), "Provider session creation was not confirmed.");
});

it("can retry a notice that failed before the blocked state was written", () => {
  const dir = tempDir("restart-notice-failed");
  const journal = new RestartJournal(dir);
  journal.prepare([{ ...entry("one"), blocked: "Permission pending" }]);
  journal.ready();
  const deliver = vi.fn();
  expect(() => journal.recover(deliver, () => { throw new Error("notice failed"); })).toThrow("notice failed");
  const notice = vi.fn();
  new RestartJournal(dir).recover(deliver, notice);
  new RestartJournal(dir).recover(deliver, notice);
  expect(deliver).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledOnce();
});

it("does not disclose or replay a delivery that throws after the claim", () => {
  const dir = tempDir("restart-delivery-failed");
  const journal = new RestartJournal(dir);
  journal.prepare([entry("one")]);
  journal.ready();
  const log = vi.spyOn(coreLog, "logCore").mockImplementation(() => {});
  const deliver = vi.fn(() => { throw new TypeError("private provider details"); });
  const notice = vi.fn();
  journal.recover(deliver, notice);
  new RestartJournal(dir).recover(deliver, notice);
  expect(deliver).toHaveBeenCalledOnce();
  expect(notice).toHaveBeenCalledOnce();
  expect(notice.mock.calls[0]?.[1]).toContain("Restart continuation stopped");
  expect(log).toHaveBeenCalledExactlyOnceWith("Restart continuation delivery failed (TypeError).");
  log.mockRestore();
  expect(restartPausedNotice(entry("one"), notice.mock.calls[0]![1], undefined, false, "zh-Hant"))
    .toBe("重啟後沒有自動接續：接回原本的對話時失敗。為了避免同一件事做兩次，我沒有自動重送任何指令。請先看一下上面最後的回覆和已產生的檔案；如果還沒做完，直接傳「繼續未完成的工作」就可以。");
  expect(readFileSync(join(dir, RESTART_FILE), "utf8")).not.toContain("private provider details");
});

it('a paused entry names the messages that waited behind it, which nothing sends now (2026-11-05: two of yours and a worker report)',()=>{
 const q=(words:string,origin:'user'|'app')=>({words,origin,userId:origin==='user'?'U':null,turnId:'t',messageId:'m',handoffId:null,conducted:false});
 const text=restartPausedNotice({...entry('bot'),queued:[q('<app_task_result task_id="0af0673d" run="1" engine="claude" status="completed">\nReport</app_task_result>','app'),q('Web page readers 這一個處理到哪裡了。','user')]},'Prompt delivery has no confirmed response yet.');
 expect(text).toMatch(/^Restart continuation paused: Prompt delivery has no confirmed response yet\.\n/);
 expect(text).toContain('These 2 messages were waiting and were not sent');
 expect(text).toContain("- a worker's report (task 0af0673d)");
 expect(text).toContain('- your message "Web page readers 這一個處理到哪裡了。"');
 expect(restartPausedNotice(entry('bot'),'why')).toBe('Restart continuation paused: why');
 const zh=restartPausedNotice(entry('bot'),'why',undefined,false,'zh-Hant');
 expect(zh).toContain('重啟後沒有自動接續：why');
 expect(zh).not.toMatch(/bot|claude/);
});

it.each([
  { origin: "app", userId: null, tabRequestId: "B0000000-0000-4000-8000-000000000005" },
  { origin: "user", userId: "chat-message", tabRequestId: "B0000000-0000-4000-8000-000000000005" },
  { origin: "user", userId: null, tabRequestId: "../invalid" },
])("rejects an invalid queued research ticket in the restart journal ($origin, $userId, $tabRequestId)", fields => {
  const dir = tempDir("restart-invalid-ticket");
  const journal = new RestartJournal(dir);
  journal.prepare([{ ...entry("bot"), queued: [{
    words: "走 A", origin: "user", userId: null, tabRequestId: "B0000000-0000-4000-8000-000000000005",
    turnId: "turn", messageId: "message", handoffId: null, conducted: false,
  }] }]);
  journal.ready();
  const path = join(dir, RESTART_FILE);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  Object.assign(saved.entries[0].queued[0], fields);
  const corrupted = JSON.stringify(saved);
  writeFileSync(path, corrupted);

  const deliver = vi.fn(), notice = vi.fn();
  expect(() => new RestartJournal(dir).recover(deliver, notice)).toThrow(/unreadable/);
  expect(deliver).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect(readFileSync(path, "utf8")).toBe(corrupted);
});

it("sends a delivery failure's class to the core's own log", () => {
  const journal = new RestartJournal(tempDir("restart-delivery-log"), line => lines.push(line));
  const lines: string[] = [];
  journal.prepare([entry("one")]);
  journal.ready();
  journal.recover(() => { throw new RangeError("private chat text"); }, () => {});
  expect(lines).toEqual(["Restart continuation delivery failed (RangeError)."]);
});
