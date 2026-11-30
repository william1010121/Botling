import { expect, it, vi } from 'vitest';
import { Core } from '../../src/core/server';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { installSignalHandlers, type SignalDeps } from '../../src/core/main-signals';
import { tempDir } from '../helpers';

/** Fake process endpoints for installSignalHandlers: never the real process.exit. */
function endpoints(){
  const handlers=new Map<string,()=>void>(), exit=vi.fn(), write=vi.fn(), log=vi.fn();
  const process={on:(name:string,fn:()=>void)=>{handlers.set(name,fn);},exit,stderr:{write}} as SignalDeps['process'];
  const input={on:(name:string,fn:()=>void)=>{handlers.set(name,fn);}};
  return {handlers,exit,write,log,process,input};
}
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return {promise,resolve};}
function fixture(syncFailure=false){
  const delayed=deferred(), plugins=deferred();
  const failure=new Error('checkpoint failed');
  const core=Object.create(Core.prototype) as any;
  core.options={dataDir:tempDir('shutdown')};
  core.bots=new Map([['failed',{shutdown:()=>syncFailure?(()=>{throw failure;})():Promise.reject(failure)}],['pending',{shutdown:()=>delayed.promise}]]);
  core.options={dataDir:mkdtempSync(join(tmpdir(),'core-shutdown-'))};
  core.plugins={shutdown:vi.fn(()=>plugins.promise)};
  return {core,delayed,plugins,failure};
}
it.each([false,true])('Core.shutdown settles every participant before rejecting (sync=%s)',async sync=>{
  const f=fixture(sync);let finished=false;
  const outcome=f.core.shutdown().then(()=>{finished=true;return null;},(e:unknown)=>{finished=true;return e;});
  await new Promise(setImmediate);expect(finished).toBe(false);
  expect(f.core.plugins.shutdown).toHaveBeenCalledOnce();
  f.delayed.resolve();f.plugins.resolve();expect(await outcome).toBeInstanceOf(Error);
});
it.each([false,true])('signal boundary waits, exits once and reports failure (failure=%s)',async failed=>{
  const pending=deferred(), disposing=deferred(), {handlers,exit,write,log,process}=endpoints();
  const startedDisposing=deferred();
  const disposeAppRuntime=vi.fn(()=>{startedDisposing.resolve();return disposing.promise;});
  const core={shutdown:vi.fn(async()=>{await pending.promise;if(failed)throw new Error('checkpoint failed');})};
  installSignalHandlers({core,disposeAppRuntime,wait,log,process});
  handlers.get('SIGTERM')!();handlers.get('SIGINT')!();
  expect(exit).not.toHaveBeenCalled();expect(core.shutdown).toHaveBeenCalledOnce();
  pending.resolve();await startedDisposing.promise;
  await new Promise(setImmediate);
  expect(disposeAppRuntime).toHaveBeenCalledOnce();expect(exit).not.toHaveBeenCalled();
  disposing.resolve();await new Promise(setImmediate);
  expect(exit).toHaveBeenCalledExactlyOnceWith(failed?1:0);
  if(failed)expect(write.mock.calls.flat().join('')).toContain('checkpoint failed');else expect(write).not.toHaveBeenCalled();
});

it('returns the quit that main uses for its own quit message, and only the first call acts',async()=>{
  const {handlers,exit,log,process}=endpoints();
  const core={shutdown:vi.fn(async()=>{})};
  const quit=installSignalHandlers({core,disposeAppRuntime:async()=>{},wait,log,process});
  quit();quit();handlers.get('SIGTERM')!();
  await new Promise(setImmediate);
  expect(core.shutdown).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('stdin-close wiring waits for Core participants and uses the shared nonzero exit boundary',async()=>{
  const f=fixture(), {handlers,exit,write,log,process,input}=endpoints();
  installSignalHandlers({core:f.core,disposeAppRuntime:async()=>{},wait,log,process,input});
  handlers.get('close')!();handlers.get('SIGTERM')!();
  await new Promise(setImmediate);expect(exit).not.toHaveBeenCalled();
  f.delayed.resolve();f.plugins.resolve();await new Promise(setImmediate);
  expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  expect(write.mock.calls.flat().join('')).toContain('checkpoint failed');
});

it.each([
  { shutdownFails: false, timesOut: false },
  { shutdownFails: true, timesOut: false },
  { shutdownFails: false, timesOut: true },
  { shutdownFails: true, timesOut: true },
])("keeps the core shutdown result after disposal ($shutdownFails, $timesOut)", async ({ shutdownFails, timesOut }) => {
  const { handlers, exit, write, log, process } = endpoints();
  const core = { shutdown: async () => { if (shutdownFails) throw new Error("checkpoint failed"); } };
  const disposing = deferred();
  const ticking = deferred();
  const deadline = vi.fn(async (_ms: number, value: boolean) => {
    await ticking.promise;
    return value;
  });
  const disposeAppRuntime = async () => {
    if (timesOut) await disposing.promise;
    throw new Error("private disposal cause");
  };
  installSignalHandlers({ core, disposeAppRuntime, wait: deadline, log, process });
  handlers.get("SIGTERM")!();
  await new Promise(setImmediate);
  if (timesOut) {
    expect(exit).not.toHaveBeenCalled();
    ticking.resolve();
    await new Promise(setImmediate);
    disposing.resolve();
    await new Promise(setImmediate);
  }
  expect(deadline).toHaveBeenCalledWith(3_000, false, { signal: expect.any(AbortSignal) });
  expect(exit).toHaveBeenCalledExactlyOnceWith(shutdownFails ? 1 : 0);
  expect(log).toHaveBeenCalledExactlyOnceWith(timesOut
    ? "Effect runtime disposal timed out after 3 seconds."
    : "Effect runtime disposal failed.");
  if (shutdownFails) expect(write).toHaveBeenCalledExactlyOnceWith("core shutdown failed: Error: checkpoint failed\n");
  else expect(write).not.toHaveBeenCalled();
});
