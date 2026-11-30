// Antigravity over ACP, in four files: the protocol client (agy-acp-protocol.ts), the runtime identity check
// (agy-acp-verify.ts), the plugins' skills for the profile (agy-acp-skills.ts) and the head (agy-acp-head.ts).
// ACP is a separate transport. The legacy headless path in agy.ts stays blocked. This file only keeps the names
// importers already use.
export { writeAgySkills } from "./agy-acp-skills";
export { ACP_TOOLS, AGY_CONVERSATION_GONE, AgyAcpProtocol, isAgyConversationGone } from "./agy-acp-protocol";
export { ACP_HARNESS_SHA, ACP_SERVER_SHA, ACP_VERSION, fileIdentity, verifyAcpRuntime, type AcpVerifyDeps } from "./agy-acp-verify";
export {
  AGY_GROUP_UNCONFIRMED,
  AGY_INSERT_NOTE,
  AGY_REPLY_REMINDER,
  AGY_RESTART_NOTE,
  AGY_WORKER_INSERT_NOTE,
  AgyAcpHead,
  agyInsertTiming,
} from "./agy-acp-head";
export { agySpawnArgs, isAgy15Command, isSupportedAcpServer, resolveAgyFileHelper } from "./agy-worker-policy";
