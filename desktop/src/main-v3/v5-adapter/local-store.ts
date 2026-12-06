// The window's own state when it runs on Core v5 (plan §3.6, Phase 1 part): the app's settings (v3's settings.json keys,
// read and changed with v3's own `settingsView` / `applySetting`), each bot's coordinator choices (engine, models,
// efforts), which Core v5 has no place for until C5: they ride on each message instead (`POST messages {engine, model, effort}`),
// and the job a new bot was made with (`bots.create`), kept until Core v5 has a place for it (C5).
// The files go through `stateFile` (symlink-safe, same-parent atomic write) in `<data>/v5-adapter/`.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { SettingsChange, SettingsView } from "../../contract";
import { Effort } from "../../contract/model-discovery";
import { pilotId, pilotModelId } from "../../contract/pilot";
import { applySetting, settingsView, type RawSettings } from "../../core/settings";
import { stateFile, type StateFile } from "../../core/state-file";
import type { HeadEngine } from "./views";

const engine = z.enum(["claude", "codex", "agy"]);
const model = pilotModelId.nullable().optional();
export const BotChoices = z.strictObject({
  primary: engine.nullable().optional(),
  model, codexModel: model, agyModel: model,
  effort: Effort.nullable().optional(),
  efforts: z.strictObject({ claude: Effort.nullable().optional(), codex: Effort.nullable().optional(), agy: Effort.nullable().optional() }).optional(),
});
export type BotChoices = z.infer<typeof BotChoices>;
const ChoicesFile = z.record(pilotId, BotChoices);
const SettingsFile = z.record(z.string(), z.unknown());
/** The contract's longest job (`bots.create`). */
const JOB_MAX = 4_000;
const JobsFile = z.record(pilotId, z.string().max(JOB_MAX));

export interface LocalStoreFiles {
  settings: StateFile<RawSettings>;
  choices: StateFile<Record<string, BotChoices>>;
  /** Absent: jobs are kept only while the window runs. */
  jobs?: StateFile<Record<string, string>>;
}

export function localStoreFiles(dir: string): LocalStoreFiles {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    settings: stateFile({ path: join(dir, "settings.json"), dataDir: dir, schema: SettingsFile, fallback: () => ({}), onCorrupt: "keep-and-rename" }),
    choices: stateFile({ path: join(dir, "bot-choices.json"), dataDir: dir, schema: ChoicesFile, fallback: () => ({}), onCorrupt: "keep-and-rename" }),
    jobs: stateFile({ path: join(dir, "bot-jobs.json"), dataDir: dir, schema: JobsFile, fallback: () => ({}), onCorrupt: "keep-and-rename" }),
  };
}

/** The language the settings say when none is chosen: the system's, as v3 reads it. */
export function systemLanguage(locale = Intl.DateTimeFormat().resolvedOptions().locale): "en" | "zh-Hant" {
  return /^zh\b/i.test(locale) ? "zh-Hant" : "en";
}

export class LocalStore {
  private raw: RawSettings;
  /** Each bot's choices (a Map, so a bot id such as "constructor" never reaches a prototype, CS-01). */
  private readonly choices: Map<string, BotChoices>;
  /** Each new bot's job (a Map, as `choices`). */
  private readonly jobs: Map<string, string>;

  constructor(private readonly files: LocalStoreFiles | null, private readonly language: "en" | "zh-Hant" = systemLanguage()) {
    this.raw = files?.settings.read() ?? {};
    this.choices = new Map(Object.entries(files?.choices.read() ?? {}));
    this.jobs = new Map(Object.entries(files?.jobs?.read() ?? {}));
  }

  settings(): SettingsView {
    return settingsView(this.raw, this.language);
  }

  /** What `change` would make of the settings, without keeping it. */
  preview(change: SettingsChange): SettingsView {
    return settingsView(applySetting(this.raw, change), this.language);
  }

  set(change: SettingsChange): SettingsView {
    const next = applySetting(this.raw, change);
    this.files?.settings.write(next);
    this.raw = next;
    return this.settings();
  }

  choicesOf(botId: string): BotChoices {
    return this.choices.get(botId) ?? {};
  }

  setChoices(botId: string, choices: BotChoices): void {
    const parsed = BotChoices.parse(choices);
    const next = new Map(this.choices);
    next.set(botId, parsed);
    this.files?.choices.write(Object.fromEntries(next));
    this.choices.set(botId, parsed);
  }

  jobOf(botId: string): string | null {
    return this.jobs.get(botId) ?? null;
  }

  /**
   * Keeps a new bot's job. It is held in memory first, so a file that cannot be written loses it only at the next start;
   * that failure is thrown for the caller to say. A bot id Core v5 would not take is refused.
   */
  keepJob(botId: string, job: string): void {
    const id = pilotId.parse(botId);
    this.jobs.set(id, job.slice(0, JOB_MAX));
    this.files?.jobs?.write(Object.fromEntries(this.jobs));
  }

  /**
   * The engine a bot's messages go to: its own, else the app's default primary, else the first default engine.
   * `chosen`: the bot or the app named one (then it is sent with each message); otherwise Core v5's own coordinator engine answers.
   */
  primaryOf(botId: string): { engine: HeadEngine; own: boolean; chosen: boolean } {
    const own = this.choicesOf(botId).primary;
    if (own) return { engine: own, own: true, chosen: true };
    const defaults = this.settings().engineDefaults;
    return { engine: defaults.primary ?? defaults.engines[0] ?? "claude", own: false, chosen: defaults.primary !== null };
  }
}
