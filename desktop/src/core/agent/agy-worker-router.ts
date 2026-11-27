import type {AgyConfig} from './agy';
import type {HeadHandlers} from './head';
import type {AgyWorkerHead} from './agy-workers';
import {agyWorkerRuntimeEnabled} from './agy-capabilities';

/** Only ACP workers enter this factory. Other providers have their own adapters. */
export function createAgyWorkerHead(config:AgyConfig,handlers:HeadHandlers,agy:(c:AgyConfig,h:HeadHandlers)=>AgyWorkerHead):AgyWorkerHead {
  if(!agyWorkerRuntimeEnabled())throw Error('App-managed engine workers are disabled pending live validation.');
  if((config.workerEngine??'agy')!=='agy')throw Error('Unsupported cross-engine worker; Claude is forbidden.');
  return agy(config,handlers);
}
