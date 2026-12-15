// Live sources for plugins (no DOM): the source rules and reading shapes of contract/live-source.ts, so a plugin's CLI or
// program part checks a source as the core reads it. The web side's "only while visible" helper is ./live.ts.
export {
  liveApprovalCommand, LIVE_SOURCE_MAX, LIVE_TAIL_BYTES, LIVE_VIEW_SOURCES, parseLiveSource,
  type LiveProgress, type LiveReading, type LiveSource,
} from "../src/contract/live-source";
