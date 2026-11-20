import { DELEGATION_CAPS, delegationPolicy } from "./prompts/delegation";
import { DEFAULT_ORCHESTRATION_RULES, type OrchestrationRules } from "./orchestration/default-rules";

/** The Antigravity coordinator's policy without an app worktree (v2 heads compose through prompt-arch). */
export const agyDelegationPolicy = (rules: OrchestrationRules = DEFAULT_ORCHESTRATION_RULES): string => delegationPolicy(DELEGATION_CAPS.agy, { engine: "agy" }, rules);
export const AGY_DELEGATION_POLICY = agyDelegationPolicy();
