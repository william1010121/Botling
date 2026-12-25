import { useEffect, useRef, useState } from 'react';
import type { ModelDiscovery, ModelEngine } from '../contract/model-discovery';
import type { Client } from './client';
import { CUSTOM_CHOICE, CustomModelBox, type CustomModelEntry } from './settings-controls';
import { botSettingsWords } from './bot-settings-text';

/** `failed`: the list is the last good one, and `message` is why it could not be read again. */
type ShownDiscovery = ModelDiscovery & { failed?: true };

/** The last `ready` list this window got per bot and engine: what a picker shows while it asks again. */
const shownLists = new WeakMap<Client, Map<string, ModelDiscovery>>();

export function useModelDiscovery(client: Client, botId: string, engine: ModelEngine, enabled: boolean) {
  const key = `${engine}:${botId}`;
  const [answer, setAnswer] = useState<{ key: string; revision: number; result: ShownDiscovery | null } | null>(null);
  // Refresh pressed: the engine itself is asked, and the list in view stays meanwhile.
  const [pressed, setPressed] = useState<{ key: string; revision: number } | null>(null);
  const generation = useRef(0);
  const asked = useRef(0);
  const presses = useRef(0);
  const wanted = pressed?.key === key ? pressed.revision : 0;
  const result: ShownDiscovery | null = !enabled ? null : answer?.key === key ? answer.result : shownLists.get(client)?.get(key) ?? null;
  useEffect(() => {
    const epoch = ++generation.current;
    if (!enabled) return;
    const refresh = wanted !== 0 && wanted !== asked.current;
    if (refresh) asked.current = wanted;
    const lists = shownLists.get(client) ?? new Map<string, ModelDiscovery>();
    shownLists.set(client, lists);
    const take = (value: ModelDiscovery) => {
      if (generation.current !== epoch) return;
      const before = lists.get(key);
      // No answer at all is no catalog (the picker says so), not a failure that hides a list it has.
      if (value?.status === 'ready') lists.set(key, value);
      else if (value?.status === 'signed-out') lists.delete(key);
      // A failure never takes a good list off the screen; its words are said under it.
      setAnswer({ key, revision: wanted, result:
        value && value.status !== 'ready' && value.status !== 'signed-out' && before ? { ...before, message: value.message, failed: true } : value ?? before ?? null });
    };
    void client.request({ type: 'engine.models', engine, botId, ...(refresh ? { refresh: true } : {}) }).then(
      take, () => take({ status: 'error', models: [], source: '', message: 'Could not load models. Retry.' }),
    );
    return () => { ++generation.current; };
  }, [client, botId, engine, enabled, key, wanted]);
  const loading = enabled && ((result === null && answer?.key !== key) || (wanted !== 0 && !(answer?.key === key && answer.revision === wanted)));
  return { result, loading, refresh: () => setPressed({ key, revision: ++presses.current }) };
}
/** `custom`: a last option "Custom model…" for an id the engine's list does not have (Claude: any `claude-*`). */
export function ModelPicker({ label, value, blank, discovery, onChange, subagents = false, custom, lang }: {
  label: string; value: string | null; blank?: string;
  discovery: ReturnType<typeof useModelDiscovery>;
  onChange: (value: string | null) => void; subagents?: boolean; custom?: CustomModelEntry; lang?: string | null;
}) {
  const words = botSettingsWords(lang);
  const unset = blank ?? words.default;
  const [typing, setTyping] = useState(false);
  const { result, loading, refresh } = discovery;
  const models = result?.status === 'ready' ? result.models : [];
  const selected = models.find(model => model.id === value);
  const missing = value !== null && !selected;
  return <div className="model-picker">
    <div className="model-picker-controls">
      <select title={value ?? unset} aria-label={label} value={typing ? CUSTOM_CHOICE : value ?? ''} onChange={event => { if (event.target.value === CUSTOM_CHOICE) { setTyping(true); return; } setTyping(false); onChange(event.target.value || null); }}>
        <button type="button" tabIndex={-1}><span className="model-selected-text">{typing ? words.custom : value === null ? unset : selected?.name ?? words.saved(value)}</span></button>
        <option value="">{unset}</option>
        {missing && <option value={value!}>{words.saved(value)}</option>}
        {models.length > 0 && <optgroup label={words.reported}>
          {models.map(model => <option key={model.id} value={model.id}>{model.name}{model.isDefault && !/default/i.test(model.name) ? ` (${words.default})` : ''}</option>)}
        </optgroup>}
        {custom && <option value={CUSTOM_CHOICE}>{words.custom}</option>}
      </select>
      <button type="button" disabled={loading}
        aria-label={words.refreshLabel(label)} onClick={refresh}>{loading ? words.loading : result?.status === 'ready' && !result.failed ? words.refresh : words.retry}</button>
    </div>
    <p className="settings-note" role="status">
      {loading ? words.loadingModels : result?.status === 'ready' && !result.failed
        ? <>{models.length ? words.modelSource(result.source.startsWith('Claude') ? 'Claude Code' : result.source.startsWith('Codex') ? 'Codex' : 'Antigravity ACP') : words.noModels} · {words.checkedOnUse}</>
        : result?.message ?? words.noCatalog}
    </p>
    {custom && typing && <div className="model-picker-controls"><CustomModelBox label={label} customIdLabel={words.customModelId} initial={value ?? ''} custom={custom} onSave={id => { setTyping(false); onChange(id); }} onCancel={() => setTyping(false)} /></div>}
    {missing && !loading && <p className="settings-note">{words.missing}</p>}
    {subagents && <p className="settings-note">{words.claudeCatalog}</p>}
  </div>;
}

export type SummaryChoice = { engine: ModelEngine; model: string };
const SUMMARY_ENGINES: { engine: ModelEngine; name: string; source: string }[] = [
  { engine: 'claude', name: 'Claude', source: 'Claude Code' }, { engine: 'codex', name: 'Codex', source: 'Codex' }, { engine: 'agy', name: 'Antigravity', source: 'Antigravity ACP' },
];
const choiceKey = (engine: ModelEngine, model: string) => `${engine}:${model}`;

/**
 * The chat summaries' model: the same lists as `ModelPicker`, grouped by engine, one select. Engines that cannot
 * write a summary (`unavailable`) are listed but disabled, with `unavailableNote` under the picker.
 */
/** `claudeCustom`: a "Custom Claude model…" option for any `claude-*` id the Claude list does not have. */
export function SummaryModelPicker({ label, value, discovery, unavailable = [], unavailableNote, onChange, claudeCustom }: {
  label: string; value: SummaryChoice;
  discovery: Record<ModelEngine, ReturnType<typeof useModelDiscovery>>;
  unavailable?: ModelEngine[]; unavailableNote?: string;
  onChange: (value: SummaryChoice) => void; claudeCustom?: CustomModelEntry;
}) {
  const [typing, setTyping] = useState(false);
  const loading = Object.values(discovery).some(one => one.loading);
  const lists = SUMMARY_ENGINES.map(item => ({ ...item, models: discovery[item.engine].result?.status === 'ready' ? discovery[item.engine].result!.models : [] }));
  const selected = lists.find(item => item.engine === value.engine)?.models.find(model => model.id === value.model);
  const missing = !selected;
  const key = choiceKey(value.engine, value.model);
  const customKey = choiceKey('claude', CUSTOM_CHOICE);
  const messages = lists.map(item => ({ item, result: discovery[item.engine].result })).filter(({ result }) => result && (result.status !== 'ready' || result.failed));
  return <div className="model-picker">
    <div className="model-picker-controls">
      <select title={`${value.engine}: ${value.model}`} aria-label={label} value={typing ? customKey : key} onChange={event => {
        const at = event.target.value.indexOf(':');
        const model = event.target.value.slice(at + 1);
        if (model === CUSTOM_CHOICE) { setTyping(true); return; }
        setTyping(false);
        onChange({ engine: event.target.value.slice(0, at) as ModelEngine, model });
      }}>
        <button type="button" tabIndex={-1}><span className="model-selected-text">{typing ? 'Custom Claude model…' : selected?.name ?? `${value.model} (saved)`}</span></button>
        {missing && <option value={key}>{value.model} (saved)</option>}
        {lists.map(item => item.models.length > 0 && <optgroup key={item.engine} label={unavailable.includes(item.engine) ? `${item.name} (not available for summaries)` : item.name}>
          {item.models.map(model => <option key={model.id} value={choiceKey(item.engine, model.id)} disabled={unavailable.includes(item.engine)}>{model.name}{model.isDefault && !/default/i.test(model.name) ? ' (default)' : ''}</option>)}
        </optgroup>)}
        {claudeCustom && !unavailable.includes('claude') && <option value={customKey}>Custom Claude model…</option>}
      </select>
      <button type="button" disabled={loading} aria-label={`Refresh ${label}`} onClick={() => Object.values(discovery).forEach(one => one.refresh())}>{loading ? 'Loading' : 'Refresh'}</button>
    </div>
    <p className="settings-note" role="status">
      {loading ? 'Loading models from the engines…' : `From ${lists.filter(item => item.models.length).map(item => item.source).join(', ') || 'no engine'} · access checked when used.`}
    </p>
    {claudeCustom && typing && <div className="model-picker-controls"><CustomModelBox label={label} initial={value.engine === 'claude' ? value.model : ''} custom={claudeCustom} onSave={id => { setTyping(false); onChange({ engine: 'claude', model: id }); }} onCancel={() => setTyping(false)} /></div>}
    {!loading && messages.map(({ item, result }) => <p key={item.engine} className="settings-note">{item.name}: {result!.message}</p>)}
    {unavailable.length > 0 && unavailableNote && <p className="settings-note">{unavailableNote}</p>}
  </div>;
}
