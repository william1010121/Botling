// Settings → Models & workers → (an engine) → Worker cache window: per model, how long an idle worker may wait for a
// follow-up before its prompt cache is likely cold (settings.json `workerCacheWindow`, contract/worker-cache-window.ts).
// One folded line under the engine's table; opened, one row per model of that engine with a compact dropdown: its
// default (the measured window, else 50 min), No limit, a preset, or a custom number of seconds.
import React, { useState } from "react";
import type { SettingsChange, SettingsView } from "../contract";
import type { ModelDiscovery } from "../contract/model-discovery";
import {
  WORKER_CACHE_WINDOW_DEFAULT_SECONDS, WORKER_CACHE_WINDOW_DEFAULTS, WORKER_CACHE_WINDOW_MAX_SECONDS, WORKER_CACHE_WINDOW_MIN_SECONDS, workerCacheDefaultSeconds, workerCacheKeys,
  type CacheEngine, type WorkerCacheValue,
} from "../contract/worker-cache-window";

type Change = (next: SettingsChange) => Promise<boolean>;
const PRESETS = [30, 60, 90, 120, 180, 300, 600, 900, 1_800, 2_700, 3_600, 7_200];
const CUSTOM = "__custom__";

/** "90 s", "3 min", "1 h 30 min". */
export function windowLabel(seconds: number): string {
  if (seconds < 120 && seconds % 60 !== 0) return `${seconds} s`;
  if (seconds < 3_600) return seconds % 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds / 60} min`;
  const h = Math.floor(seconds / 3_600), m = Math.round((seconds % 3_600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** The models listed for `engine`: the measured families, the ones saved, the engine's known names and what its runtime reports. */
export function cacheWindowModels(engine: CacheEngine, saved: Readonly<Record<string, unknown>>, discovery: ModelDiscovery | null, known: readonly { id: string; label: string }[] = []) {
  const rows = new Map<string, string>();
  const add = (id: string, label: string) => { if (id && !rows.has(id)) rows.set(id, label); };
  const prefix = `${engine}/`;
  for (const key of Object.keys(WORKER_CACHE_WINDOW_DEFAULTS)) if (key.startsWith(prefix)) add(key.slice(prefix.length), `${key.slice(prefix.length)} · every effort`);
  for (const model of known) add(model.id, model.label);
  if (discovery?.status === "ready") for (const model of discovery.models) add(model.id, model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id);
  for (const key of Object.keys(saved)) if (key.startsWith(prefix)) add(key.slice(prefix.length), key.slice(prefix.length));
  return [...rows].map(([id, label]) => ({ id, label }));
}

/** What `model` has when its own entry is left out: a saved family choice, else its default (measured, else 50 min). Null: no limit. */
function inherited(engine: CacheEngine, model: string, saved: Readonly<Record<string, unknown>>): { seconds: number | null; from: "family" | "measured" | null } {
  const keys = workerCacheKeys(engine, model);
  const [, family] = keys;
  if (family && Object.hasOwn(saved, family)) {
    const value = saved[family];
    if (value === "none") return { seconds: null, from: "family" };
    if (typeof value === "number") return { seconds: value, from: "family" };
  }
  const measured = keys.some((key) => Object.hasOwn(WORKER_CACHE_WINDOW_DEFAULTS, key));
  return { seconds: workerCacheDefaultSeconds(engine, model), from: measured ? "measured" : null };
}

function ModelRow({ engine, model, label, saved, change }: { engine: CacheEngine; model: string; label: string; saved: Readonly<Record<string, unknown>>; change: Change }) {
  const key = `${engine}/${model}`;
  const own = Object.hasOwn(saved, key) ? saved[key] as WorkerCacheValue : undefined;
  const base = inherited(engine, model, saved);
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useState("");
  const set = (window: WorkerCacheValue | null) => void change({ key: "workerCacheWindow", value: { model: key, window } });
  const blank = `Default · ${base.seconds === null ? "no limit" : windowLabel(base.seconds)}${base.from === "measured" ? " (measured)" : base.from === "family" ? " (family)" : ""}`;
  const options = [...new Set([...PRESETS, ...(typeof own === "number" ? [own] : [])])].sort((a, b) => a - b);
  const seconds = Number(draft);
  const valid = Number.isInteger(seconds) && seconds >= WORKER_CACHE_WINDOW_MIN_SECONDS && seconds <= WORKER_CACHE_WINDOW_MAX_SECONDS;
  const name = `Cache window for ${model}`;
  return (
    <div className="mw-cache-row">
      <span><strong>{label}</strong>{own !== undefined && <span className="settings-hint mw-own-diff"> · custom</span>}</span>
      <span className="mw-cache-control">
        <select aria-label={name} title={name} value={typing ? CUSTOM : own === undefined ? "" : String(own)} onChange={(event) => {
          const value = event.target.value;
          if (value === CUSTOM) { setDraft(typeof own === "number" ? String(own) : ""); setTyping(true); return; }
          setTyping(false);
          set(value === "" ? null : value === "none" ? "none" : Number(value));
        }}>
          <option value="">{blank}</option>
          <option value="none">No limit</option>
          {options.map((n) => <option key={n} value={String(n)}>{windowLabel(n)}</option>)}
          <option value={CUSTOM}>Custom…</option>
        </select>
        {typing && <>
          <input type="number" className="mw-cache-seconds" aria-label={`${name} in seconds`} min={WORKER_CACHE_WINDOW_MIN_SECONDS} max={WORKER_CACHE_WINDOW_MAX_SECONDS} step={1}
            value={draft} placeholder="seconds" autoFocus onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && valid) { setTyping(false); set(seconds); } if (event.key === "Escape") setTyping(false); }} />
          <button type="button" className="settings-link" disabled={!valid} aria-label="Save"
            title={valid ? "Save" : `Whole seconds, ${WORKER_CACHE_WINDOW_MIN_SECONDS}–${WORKER_CACHE_WINDOW_MAX_SECONDS}`}
            onClick={() => { setTyping(false); set(seconds); }}>✓</button>
        </>}
      </span>
    </div>
  );
}

type RowsProps = { engine: CacheEngine; settings: SettingsView; change: Change; discovery: ModelDiscovery | null; known?: readonly { id: string; label: string }[] };
export function WorkerCacheWindowRows({ engine, settings, change, discovery, known }: RowsProps) {
  const [open, setOpen] = useState(false);
  const saved = settings.workerCacheWindow ?? {};
  const custom = Object.keys(saved).filter((key) => key.startsWith(`${engine}/`)).length;
  const measured = Object.keys(WORKER_CACHE_WINDOW_DEFAULTS).some((key) => key.startsWith(`${engine}/`));
  const models = open ? cacheWindowModels(engine, saved, discovery, known) : [];
  const fallback = windowLabel(WORKER_CACHE_WINDOW_DEFAULT_SECONDS);
  const summary = [measured ? `measured defaults, else ${fallback}` : `${fallback} by default`, ...(custom ? [`${custom} custom`] : [])].join(" · ");
  return (
    <section className="mw-card mw-cache" aria-label="Worker cache window">
      <div className="mw-rows">
        <div className="mw-own mw-cache-fold">
          <button type="button" className="mw-cache-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span>Worker cache window <span className="settings-hint mw-own-diff">· {summary}</span>
              <span className="settings-hint">How long an idle worker may wait for a follow-up before its prompt cache is likely cold.
                Past it the bot hands off a fresh worker instead of resuming.{engine === "claude" ? ` A Claude worker’s process also ends then (with No limit, after ${fallback}).` : ""}</span></span>
            <span className="settings-hint">{open ? "Hide ▴" : "Show ▾"}</span>
          </button>
          {open && <div className="mw-own-list mw-cache-list">
            {models.map((model) => <ModelRow key={model.id} engine={engine} model={model.id} label={model.label} saved={saved} change={change} />)}
            {!models.length && <p className="settings-hint">No models known yet for this engine.</p>}
          </div>}
        </div>
      </div>
    </section>
  );
}
