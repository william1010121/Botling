import { z } from "zod";

/** An install `claude update` is not run on: Homebrew's (brew upgrades it), or one of a kind Botling does not know. */
export const ClaudeUpdateBlock = z.enum(["homebrew", "other"]);
export type ClaudeUpdateBlock = z.infer<typeof ClaudeUpdateBlock>;
/**
 * The last update the user asked for (`doctor.updateClaude`); `detail` is one line of the command's own words. `done`
 * with `to` equal to `from`: the command found nothing newer to install.
 */
export const ClaudeUpdate = z.strictObject({
  state: z.enum(["running", "done", "failed"]), from: z.string().nullable(), to: z.string().nullable(),
  reason: z.enum([...ClaudeUpdateBlock.options, "notFound", "timeout", "exit", "unchanged", "noVersion"]).nullable(), detail: z.string().nullable(),
});
export type ClaudeUpdate = z.infer<typeof ClaudeUpdate>;
export const DoctorCheck = z.strictObject({
  tool: z.enum(["claude", "codex", "antigravity"]), name: z.string(), isRequired: z.boolean(), minimum: z.string(),
  status: z.enum(["ok", "warning", "failing"]), version: z.string().nullable(), path: z.string().nullable(),
  auth: z.string().nullable(), latest: z.string().nullable(), summary: z.string(), fix: z.string().nullable(),
  updateBlocked: ClaudeUpdateBlock.optional(),
});
export type DoctorCheck = z.infer<typeof DoctorCheck>;
export const DoctorView = z.strictObject({
  checks: z.array(DoctorCheck), isRunning: z.boolean(), checkedAt: z.number().nullable(),
  includedLatest: z.boolean(), needsAttention: z.boolean(), claudeUpdate: ClaudeUpdate.optional(),
});
export type DoctorView = z.infer<typeof DoctorView>;
