// Source-only release gate. No environment, settings, tool argument or login can change it: the value is the
// `appWorkers` field of `ENGINE_CAPABILITIES.agy` (capabilities.ts). Each provider enforces its worker permission policy.
// Offline tests replace this module; they must also replace every process/engine transport.
import { ENGINE_CAPABILITIES } from "./capabilities";

export function agyWorkerRuntimeEnabled(): boolean { return ENGINE_CAPABILITIES.agy.appWorkers; }
