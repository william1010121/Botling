// Source-only release gate. No environment, settings, tool argument or login can change it.
// The ACP transport for app-managed workers is enabled. Each provider enforces its worker permission policy.
// Offline tests replace this module; they must also replace every process/engine transport.
export function agyWorkerRuntimeEnabled(): boolean { return true; }
