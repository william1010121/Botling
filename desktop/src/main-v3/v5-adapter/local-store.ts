// The window's own state when it runs on Core v5 (plan §3.6, Phase 1 part): the app's settings (v3's settings.json keys,
// read and changed with v3's own `settingsView` / `applySetting`) and each bot's coordinator choices (engine, models,
// efforts), which Core v5 has no place for until C5: they ride on each message instead (`POST messages {engine, model, effort}`).
// Both files go through `stateFile` (symlink-safe, same-parent atomic write) in `<data>/v5-adapter/`.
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

export interface LocalStoreFiles { settings: StateFile<RawSettings>; choices: StateFile<Record<string, BotChoices>> }

export function localStoreFiles(dir: string): LocalStoreFiles {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    settings: stateFile({ path: join(dir, "settings.json"), dataDir: dir, schema: SettingsFile, fallback: () => ({}), onCorrupt: "keep-and-rename" }),
    choices: stateFile({ path: join(dir, "bot-choices.json"), dataDir: dir, schema: ChoicesFile, fallback: () => ({}), onCorrupt: "keep-and-rename" }),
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

  constructor(private readonly files: LocalStoreFiles | null, private readonly language: "en" | "zh-Hant" = systemLanguage()) {
    this.raw = files?.settings.read() ?? {};
    this.choices = new Map(Object.entries(files?.choices.read() ?? {}));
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
