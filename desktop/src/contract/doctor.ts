import { z } from "zod";

/**
 * Why a program is not updated from here: Homebrew without its brew, no npm for its npm prefix, installed with bun or
 * pnpm, an install of a kind Botling does not know, the tested Antigravity runtime, or a newest version Botling cannot
 * start.
 */
export const UpdateBlock = z.enum(["homebrew", "noNpm", "bun", "pnpm", "other", "pinned", "unsupported"]);
export type UpdateBlock = z.infer<typeof UpdateBlock>;
/** How long an update may run before it is stopped. */
export const UPDATE_MINUTES = { claude: 5, codex: 10, antigravity: 10 } as const;
/**
 * The last update of one program the user asked for (`doctor.update`); `detail` is one line of the command's own words.
 * `done` with `to` equal to `from`: the command found nothing newer to install. `confirm`: nothing ran, because
 * `workers` and `turns` are at work on that engine; asking again with `confirmed` runs it.
 */
export const ProviderUpdate = z.strictObject({
  state: z.enum(["running", "confirm", "done", "failed"]), from: z.string().nullable(), to: z.string().nullable(),
  reason: z.enum([...UpdateBlock.options, "notFound", "timeout", "exit", "permission", "unchanged", "noVersion", "noLatest", "rejected"]).nullable(), detail: z.string().nullable(),
  workers: z.number().int().optional(), turns: z.number().int().optional(),
});
export type ProviderUpdate = z.infer<typeof ProviderUpdate>;
export const DoctorCheck = z.strictObject({
  tool: z.enum(["claude", "codex", "antigravity"]), name: z.string(), isRequired: z.boolean(), minimum: z.string(),
  status: z.enum(["ok", "warning", "failing"]), version: z.string().nullable(), path: z.string().nullable(),
  auth: z.string().nullable(), latest: z.string().nullable(), summary: z.string(), fix: z.string().nullable(),
  updateBlocked: UpdateBlock.optional(), updateCommand: z.string().optional(),
});
export type DoctorCheck = z.infer<typeof DoctorCheck>;
export const DoctorView = z.strictObject({
  checks: z.array(DoctorCheck), isRunning: z.boolean(), checkedAt: z.number().nullable(),
  includedLatest: z.boolean(), needsAttention: z.boolean(),
  updates: z.strictObject({ claude: ProviderUpdate.optional(), codex: ProviderUpdate.optional(), antigravity: ProviderUpdate.optional() }).optional(),
});
export type DoctorView = z.infer<typeof DoctorView>;
