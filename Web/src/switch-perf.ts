export interface SwitchTrace {
  id: string;
  startMs: number;
}

export const switchClock = () => performance.timeOrigin + performance.now();

export function switchPerf(mark: string, trace: SwitchTrace, botId: string, detail: Record<string, string | number | boolean> = {}) {
  const atMs = switchClock();
  console.info("Botling perf " + JSON.stringify({ mark, traceId: trace.id, botId, atMs, ms: Math.round(atMs - trace.startMs), ...detail }));
}
