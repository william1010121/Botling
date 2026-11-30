// Settings → Skills (per-bot special skills, M8b follow-up): what the page shows (`skills.view`) and the words of its commands.
// A skill is a folder with a SKILL.md. Four places give them: the shared folder every bot has (`common`, `<data>/common-skills`),
// plugins (`plugin`, read only: they follow the plugin's switch), the user's own folders (`user`: ~/.claude/skills, ~/.agents/skills)
// and the app's own `<data>/special-skills` (`folder`). Special skills are the names in settings.json `botSkills`.
import { z } from "zod";
import { BotId } from "./views";

/** A skill name: a safe folder name (the same pattern as prompt-arch/words.ts SPECIAL_SKILL_NAME). */
export const SkillName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const SKILL_CATEGORIES = ["browser", "charts", "cloud", "research", "writing", "media", "dev", "other"] as const;
export const SkillCategory = z.enum(SKILL_CATEGORIES);
export type SkillCategory = z.infer<typeof SkillCategory>;
export const SkillSource = z.enum(["common", "plugin", "user", "folder"]);
/** The engines a bot can run on (the same ids as `BotView.heads`). */
export const SkillEngine = z.enum(["claude", "codex", "agy"]);
export type SkillEngine = z.infer<typeof SkillEngine>;

export const SkillView = z.strictObject({
  name: SkillName,
  source: SkillSource,
  /** Where it lives, for people: `~/.claude/skills`, `common-skills`, a plugin's name. */
  where: z.string().max(300),
  description: z.string().max(400),
  category: SkillCategory,
  /** Source labels for the copies that each engine can use. Multiple versions can share a name. */
  availableFrom: z.partialRecord(SkillEngine, z.array(z.string().max(300)).max(20)).optional(),
  /** Claude bots that receive an additional copy through their per-bot setting. */
  claudeBots: z.array(BotId).max(500).optional(),
  /** A shared-list change waiting to be applied: this skill will join (`add`) or leave (`remove`) the shared set. */
  pending: z.enum(["add", "remove"]).optional(),
});
export type SkillView = z.infer<typeof SkillView>;

export const SkillsBotView = z.strictObject({
  id: BotId,
  name: z.string().max(200),
  folder: z.string().max(4_000),
  role: z.enum(["main", "manager", "bot"]),
  /** A turn or a subagent is at work now. */
  running: z.boolean(),
  /** The names its special skills are (settings.json `botSkills`), including any no source has any more. */
  special: z.array(SkillName).max(12),
});
export type SkillsBotView = z.infer<typeof SkillsBotView>;

export const SkillsView = z.strictObject({
  skills: z.array(SkillView).max(2_000),
  /** False if Codex could not confirm what it will load. */
  codexChecked: z.boolean().optional(),
  bots: z.array(SkillsBotView).max(500),
  /** The shared set in force (with a SKILL.md), plugins' skills not counted. */
  common: z.array(SkillName).max(2_000),
  /** Edits of the shared set not applied yet; `whenIdle`: apply by itself once no bot is running. */
  pending: z.strictObject({ add: z.array(SkillName).max(200), remove: z.array(SkillName).max(200), whenIdle: z.boolean() }),
  /** The bots at work now (what applying now would cost their prompt cache). */
  running: z.array(z.strictObject({ id: BotId, name: z.string().max(200) })).max(500),
  /** At most this many special skills per bot. */
  max: z.number().int().positive(),
  /** The last time pending edits were applied (this run of the core); `at` is ms since 1970. */
  lastApplied: z.strictObject({ at: z.number(), add: z.array(SkillName).max(200), remove: z.array(SkillName).max(200), failed: z.array(SkillName).max(200), bots: z.number().int().nonnegative(), auto: z.boolean() }).nullable(),
});
export type SkillsView = z.infer<typeof SkillsView>;
