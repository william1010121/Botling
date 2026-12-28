// Settings → Models & workers → Special jobs → Report writer: the engine, model and effort of the worker that writes
// research tickets' reports (settings.json `reportWriter`; core/worker-core continues a recent writer).
import type { SettingsChange, SettingsView } from "../contract";
import type { Client } from "./client";
import { useModelDiscovery } from "./ModelPicker";
import { CLAUDE_MODELS, claudeCustom, effortChoices, effortInModel, modelEfforts, ModelSelect, Row, SelectSetting } from "./settings-controls";
import { botSettingsWords } from "./bot-settings-text";
import { ENGINE_NAMES, type EngineId } from "./bot-defaults";
import { EngineMark } from "./engine-mark";
import type { CodexModelOption } from "./chat-summaries";
import { DEFAULT_REPORT_WRITER } from "../contract/research-tickets";

export function ReportWriterRow({ client, settings, change, modelBotId, codexModels }: {
  client: Client; settings: SettingsView; change: (next: SettingsChange) => Promise<boolean>; modelBotId: string | null; codexModels: CodexModelOption[];
}) {
  const writer = settings.reportWriter;
  const engine = writer.engine;
  const discovery = useModelDiscovery(client, modelBotId ?? "", engine, !!modelBotId).result;
  // A model whose id names its level (the default Neon Low) runs at it: its effort shows that level, greyed out.
  const inModel = effortInModel(engine, writer.model, effortChoices(engine, modelEfforts(discovery, writer.model)), botSettingsWords(settings.effectiveLanguage).effortInModel);
  const efforts = inModel?.choices ?? effortChoices(engine, modelEfforts(discovery, writer.model));
  const save = (next: SettingsView["reportWriter"]) => void change({ key: "reportWriter", value: next });
  const fixed = engine === "claude" ? CLAUDE_MODELS : engine === "codex" && discovery?.status !== "ready" ? codexModels.map(entry => ({ id: entry.id, label: entry.name })) : undefined;
  return (
    <Row label="Report writer" hint="Writes research tickets’ reports and cards from the workers’ data. Ask in chat for a better redo and that one report uses a stronger model of this engine. The same writer goes on for up to an hour after its last job, within its model’s worker cache window; a change here starts a new one.">
      <span title={ENGINE_NAMES[engine]} aria-hidden="true"><EngineMark engine={engine} /></span>
      <select aria-label="Report writer's engine" title={ENGINE_NAMES[engine]} value={engine}
        onChange={event => {
          // Back on the default's engine: the default's model (Neon Low), not that engine's own default.
          const next = event.target.value as EngineId;
          save(next === DEFAULT_REPORT_WRITER.engine ? { ...DEFAULT_REPORT_WRITER } : { engine: next, model: null, effort: null });
        }}>
        {(["claude", "codex", "agy"] as const).map(id => <option key={id} value={id}>{ENGINE_NAMES[id]}</option>)}
      </select>
      <ModelSelect label="Report writer's model" blank="Default" discovery={discovery} options={fixed} value={writer.model}
        custom={engine === "claude" ? claudeCustom : undefined}
        onChange={model => {
          const levels = modelEfforts(discovery, model);
          save({ engine, model, effort: writer.effort && levels && !levels.includes(writer.effort) ? null : writer.effort ?? null });
        }} />
      <SelectSetting label="Report writer's effort" title={inModel?.title ?? "Effort"} blank="Default" options={efforts} value={inModel?.level ?? writer.effort ?? null}
        disabled={!efforts.length || !!inModel} onChange={effort => save({ engine, model: writer.model, effort: (effort as SettingsView["reportWriter"]["effort"]) ?? null })} />
    </Row>
  );
}
