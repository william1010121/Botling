// The shown bot's own choices, in the right panel one level in (1.x's SettingsPage in DetailPanel). Each row shows the
// value in use and whether it follows the app's default ("App default") or is this bot's own ("Own · app default: …",
// marked); each engine has "Use app defaults". Changing the app's defaults is Settings → Models & workers.
import React, { useEffect, useState } from "react";
import type { BotSettingsView, BotView, SettingsView } from "../contract";
import { CLAUDE_MODEL_HINT } from "../contract/claude-model";
import { defaultWorkerModel, effectiveWorkerRoute } from "../contract/worker-default-model";
import type { Client } from "./client";
import { ModelPicker, useModelDiscovery } from "./ModelPicker";
import { BotSkills, useSkillsView } from "./BotSkills";
import { ENGINE_ICONS } from "../../../Web/src/engine-icons";
import { BotExternalMcp, useExternalMcp } from "./BotExternalMcp";
import { Kept, useLastAnswer } from "./last-answer";
import { AlwaysAllowed } from "./AlwaysAllowed";
import { Group, Row, SelectSetting, Toggle, claudeCustom, effortChoices, effortInModel, modelEfforts, why } from "./settings-controls";
import { botSettingsWords } from "./bot-settings-text";
import { choiceLabel, defaultsChange, sameAsHead, engineChoices, ENGINE_NAMES, type ChoiceRow, type ConfigureChange, type EngineId } from "./bot-defaults";

const isBotSettings = (value: unknown): value is BotSettingsView => Array.isArray((value as Partial<BotSettingsView> | null)?.engines);

export function BotSettings({ client, bot, settings = null, onOpenAppSettings, onOpenSkills }: { client: Client; bot: BotView; settings?: SettingsView | null; onOpenAppSettings?: () => void; onOpenSkills?: () => void }) {
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <>
      {problem && <p className="settings-problem" role="alert">{problem}</p>}
      <ThisBot key={bot.id} client={client} bot={bot} appSettings={settings} onProblem={setProblem} onOpenAppSettings={onOpenAppSettings} onOpenSkills={onOpenSkills} />
    </>
  );
}

function ThisBot({ client, bot, appSettings, onProblem, onOpenAppSettings, onOpenSkills }: { client: Client; bot: BotView; appSettings: SettingsView | null; onProblem: (problem: string | null) => void; onOpenAppSettings?: () => void; onOpenSkills?: () => void }) {
  // The last view of this bot is drawn at once; its controls wait for this opening's own answer.
  const answer = useLastAnswer(client, `bot.settings:${bot.id}`, () => client.request({ type: "bot.settings", botId: bot.id }), isBotSettings,
    { again: bot.heads.length, onError: (failure) => { if (failure !== null) onProblem(why(failure)); } });
  const view = answer.view;
  const [fetched, setFetched] = useState<SettingsView | null>(null);
  // The app's defaults, to compare with (asked for when the caller has none; a reply without them compares nothing).
  const settings = appSettings ?? (fetched?.engineDefaults ? fetched : null);
  const engines = view?.engines ?? bot.heads;
  const routes = settings ? settings.workerRoutes : view?.workerRoutes;
  const routeFor = (head: EngineId) => effectiveWorkerRoute(head, view?.workerRoute, routes);
  const discovers = (engine: EngineId) => engines.includes(engine) || engines.some((head) => routeFor(head)?.engine === engine);
  const discovery = {
    claude: useModelDiscovery(client, bot.id, "claude", discovers("claude")),
    codex: useModelDiscovery(client, bot.id, "codex", discovers("codex")),
    agy: useModelDiscovery(client, bot.id, "agy", discovers("agy")),
  };
  // Asked beside the settings, not after them: the panel's parts arrive together.
  const skills = useSkillsView(client, engines.includes("claude"), onProblem);
  const externalMcp = useExternalMcp(client, bot.id, engines.includes("claude"), onProblem);
  useEffect(() => { if (!appSettings) void client.request({ type: "settings.get" }).then(setFetched, () => {}); }, [client, appSettings]);
  const changed = (request: Promise<unknown>) => {
    void request.then((next) => { if (!answer.take(next)) void answer.refresh(); }, (failure) => { onProblem(why(failure)); void answer.refresh(); });
  };
  const configure = (change: ConfigureChange) => {
    // Nothing is changed from a view this opening has not read (`Kept` holds the presses; this holds the rest).
    if (!answer.fresh) return;
    onProblem(null);
    answer.drop();
    changed(client.request({ type: "bot.configure", botId: bot.id, ...change }));
  };
  const setHeads = (next: EngineId[]) => {
    if (!answer.fresh) return;
    onProblem(null);
    answer.drop();
    changed(client.request({ type: "heads.set", botId: bot.id, engines: next }).then(() => client.request({ type: "bot.settings", botId: bot.id })));
  };
  if (!view) return null;
  const two = view.engines.length > 1;
  const workers = view.codexWorkers ?? { model: null, effort: null, fast: null };
  const lang = settings?.effectiveLanguage;
  const words = botSettingsWords(lang);
  const custom = { ...claudeCustom, invalid: words.invalidClaude(CLAUDE_MODEL_HINT) };
  const modelName = (engine: EngineId, id: string) => {
    const found = discovery[engine].result;
    return found?.status === "ready" ? found.models.find((model) => model.id === id)?.name : undefined;
  };
  /** The model an effort row applies to: the head's, or the workers' own (unset: the head's). */
  const effortModel = (engine: EngineId, workers: boolean): string | null => {
    const head = engine === "claude" ? view.model : engine === "codex" ? view.codexModel : view.agyModel;
    if (!workers) return head ?? null;
    return (engine === "claude" ? view.subagentModel : engine === "codex" ? view.codexWorkers?.model : view.agyWorkerModel) ?? head ?? null;
  };
  /** The control of one row: what it shows and the change it makes. */
  const control = (row: ChoiceRow): React.ReactNode => {
    const name = ENGINE_NAMES[row.engine];
    const label = words.controlLabel(name, words.fields[row.field]);
    const value = typeof row.value === "string" ? row.value : null;
    const effort = (blank: string, onChange: (level: BotSettingsView["effort"]) => void) => {
      // Only the levels its model takes; a model that takes none (ACP Orchestrator) keeps the row, greyed out. A model
      // whose id names its level (Antigravity's gemini-4-neon-low) shows that level, greyed out: it runs at it.
      const model = effortModel(row.engine, row.field === "workerEffort");
      const narrowed = effortChoices(row.engine, modelEfforts(discovery[row.engine].result, model));
      const fixed = effortInModel(row.engine, model, narrowed, words.effortInModel);
      const choices = fixed?.choices ?? narrowed;
      return <SelectSetting label={label} blank={blank} options={choices.map(({ id }) => ({ id, label: words.efforts[id] }))} value={fixed?.level ?? value}
        disabled={!choices.length || !!fixed} title={fixed?.title ?? (choices.length ? undefined : words.noEffort)} onChange={(level) => onChange(level as BotSettingsView["effort"])} />;
    };
    // What "Same as head" is in this bot: its head's model (by the engine's own name for it) or effort.
    const head = (field: "workerModel" | "workerEffort") => sameAsHead(view, row.engine, field, (id) => modelName(row.engine, id), lang);
    switch (`${row.engine}.${row.field}`) {
      // Models: what the engine reports, with its loading state, Refresh and a saved ID kept when the list lacks it.
      case "claude.model": return <ModelPicker lang={lang} label={label} blank={words.engineDefault(name)} discovery={discovery.claude} value={value} custom={custom} onChange={(model) => configure({ model })} />;
      case "claude.workerModel": return <ModelPicker lang={lang} label={label} blank={head("workerModel")} discovery={discovery.claude} value={value} subagents custom={custom} onChange={(subagentModel) => configure({ subagentModel })} />;
      case "claude.workerEffort": return effort(head("workerEffort"), (subagentEffort) => configure({ subagentEffort }));
      case "codex.model": return <ModelPicker lang={lang} label={label} blank={words.engineDefault(name)} discovery={discovery.codex} value={value} onChange={(codexModel) => configure({ codexModel })} />;
      case "codex.workerModel": return <ModelPicker lang={lang} label={label} blank={head("workerModel")} discovery={discovery.codex} value={value} onChange={(model) => configure({ codexWorkers: { ...workers, model } })} />;
      case "codex.workerEffort": return effort(head("workerEffort"), (level) => configure({ codexWorkers: { ...workers, effort: level ?? null } }));
      case "codex.workerFast": return <SelectSetting label={label} blank={words.sameAsHead} options={[{ id: "fast", label: words.fast }, { id: "standard", label: words.standard }]} value={row.value === true ? "fast" : row.value === false ? "standard" : null}
        onChange={(choice) => configure({ codexWorkers: { ...workers, fast: choice === null ? null : choice === "fast" } })} />;
      case "agy.model": return <ModelPicker lang={lang} label={label} blank={words.engineDefault(name)} discovery={discovery.agy} value={value} onChange={(agyModel) => configure({ agyModel })} />;
      case "agy.workerModel": return <ModelPicker lang={lang} label={label} blank={head("workerModel")} discovery={discovery.agy} value={value} onChange={(agyWorkerModel) => configure({ agyWorkerModel })} />;
      case "agy.workerEffort": return effort(head("workerEffort"), (agyWorkerEffort) => configure({ agyWorkerEffort }));
      default: return effort(words.default, (level) => configure({ efforts: { [row.engine]: level } }));
    }
  };
  const hintFor = (row: ChoiceRow) => !settings ? undefined : row.own
    ? words.own(choiceLabel(row.engine, row.field, row.appDefault, lang)) : words.appDefault;

  return (
    <>
      <Kept fresh={answer.fresh} failed={answer.failed}>
      <Group title={words.engines} note={words.enginesHelp}>
        {(["claude", "codex", "agy"] as const).map((engine) => {
          const on = view.engines.includes(engine);
          // 1.x's "Engines in this bot": the only head cannot go; turning off the first of two runs the bot on the other, through a handoff.
          return <Toggle key={engine} label={ENGINE_NAMES[engine]} checked={on} disabled={bot.phase === "switching" || (on && !two)}
            onChange={(wanted) => setHeads(wanted ? [...view.engines, engine] : view.engines.filter((candidate) => candidate !== engine))} />;
        })}
      </Group>
      {two && (
        <Group title={words.primary} note={words.primaryHelp}>
          <Row label={words.primary} className={view.primary ? "own" : undefined} hint={view.primary ? words.own(ENGINE_NAMES[settings?.engineDefaults.primary ?? view.engines[0]!]) : words.appDefault}>
            <SelectSetting label={words.primary} blank={words.followPrimary(ENGINE_NAMES[view.primaryEffective ?? view.engines[0]!])} options={view.engines.map((engine) => ({ id: engine, label: ENGINE_NAMES[engine] }))} value={view.primary ?? null}
              onChange={(value) => configure({ primary: value as BotSettingsView["engines"][number] | null })} />
          </Row>
        </Group>
      )}
      {view.engines.map((engine) => {
        const rows = engineChoices(view, settings, engine);
        const own = rows.some((row) => row.own);
        const route = routeFor(engine);
        const worker = defaultWorkerModel(engine, route, view);
        const crossEngine = worker.engine !== engine;
        const routedModel = crossEngine || !!route?.model || !!view.workerRoute;
        const engineName = ENGINE_NAMES[engine];
        const disclosed = rows.filter((row) => routedModel && (
          row.field === "workerModel" || (crossEngine || !!route?.effort) && row.field === "workerEffort"
          || crossEngine && row.field === "workerFast"
        ));
        const hasOverride = disclosed.some((row) => row.own);
        return (
          <Group key={engine} title={ENGINE_NAMES[engine]} className="bot-engine"
            action={<>
              {engine === "agy" && <span className="settings-tag">{words.preview}</span>}
              {settings && <span className="settings-group-action">{own
                ? <button type="button" className="settings-link" aria-label={`${engineName}: ${words.useDefaults.toLowerCase()}`} onClick={() => configure(defaultsChange(view, settings!, engine))}>{words.useDefaults}</button>
                : <span className="settings-hint">{words.follows}</span>}</span>}
            </>}
            note={engine === "agy" ? words.agyHelp : engine === "codex" ? words.codexHelp : undefined}>
            {rows.map((row) => {
              const label = words.fields[row.field];
              if (row.field !== "workerModel" && disclosed.includes(row)) return null;
              if (row.field === "workerModel" && routedModel) {
                const workerName = (worker.model ? modelName(worker.engine, worker.model) : null)
                  ?? choiceLabel(worker.engine, "model", worker.model, lang);
                return (
                  <Row key={row.field} label={label} className="bot-worker-model">
                    <span className="bot-worker-route">
                      <span role="img" aria-label={ENGINE_NAMES[worker.engine]} title={ENGINE_NAMES[worker.engine]}
                        dangerouslySetInnerHTML={{ __html: ENGINE_ICONS[worker.engine] }} />
                      <strong>{workerName}</strong>
                      {!view.workerRoute && <span className="settings-hint">· {words.routing}</span>}
                      {route?.effort && <span className="settings-hint">· {words.routedEffort(choiceLabel(worker.engine, "workerEffort", route.effort, lang))}</span>}
                      {view.workerRoute && <span className="settings-tag">{words.override}</span>}
                      {view.workerRoute && <button type="button" className="settings-link" onClick={() => configure({ workerRoute: null })}>{words.useDefaults}</button>}
                    </span>
                    <details className="bot-worker-engine-options">
                      <summary>{label}{hasOverride && <span className="settings-tag">{words.override}</span>}</summary>
                      <p className="settings-note">{crossEngine ? words.explicitDispatch(engineName) : words.engineFallback(engineName)}</p>
                      {hintFor(row) && <p className="settings-note">{hintFor(row)}</p>}
                      {control(row)}
                      {disclosed.filter((setting) => setting !== row).map((setting) => (
                        <Row key={setting.field} label={words.fields[setting.field]} className={setting.own ? "own" : undefined} hint={hintFor(setting)}>
                          {control(setting)}
                        </Row>
                      ))}
                    </details>
                  </Row>
                );
              }
              return (
                <Row key={row.field} label={label} className={row.own ? "own" : undefined} hint={hintFor(row)}>
                  {control(row)}
                </Row>
              );
            })}
          </Group>
        );
      })}
      </Kept>
      <AlwaysAllowed client={client} botId={bot.id} phase={bot.phase} lang={lang ?? null} />
      {view.engines.includes("claude") && <BotSkills client={client} botId={bot.id} lang={lang ?? null} onProblem={onProblem} onOpenSkills={onOpenSkills} answer={skills} />}
      {view.engines.includes("claude") && skills.settled && <BotExternalMcp client={client} botId={bot.id} lang={lang ?? null} onProblem={onProblem} answer={externalMcp} />}
      {onOpenAppSettings && <p className="settings-note"><button type="button" className="settings-link" onClick={onOpenAppSettings}>{words.openDefaults}</button></p>}
    </>
  );
}

