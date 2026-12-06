import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode,
  type RefObject } from "react";
import { framePinTextFits, pilotEngineModels, pilotComposerEngines, type pilotEngines, type PilotEffort, type PilotEngineModel, type PilotSnapshot } from "../../contract/pilot";
import { Icon, type IconName } from "../icons";
import { EFFORTS } from "../settings-controls";
import { usePilotActions } from "./actions";

// The engines' marks, the same shapes as Web/src/engine-icons.ts (24-grid). The colour comes from the page's tokens
// (--claude, --codex, --purple); the engine's name is the tooltip (UI-01: a logo, never "Cl / Cx / Ag").
export type ComposerEngine = typeof pilotComposerEngines[number];
type Engine = typeof pilotEngines[number];
export const engineNames: Record<ComposerEngine, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };

export function EngineMark({ engine, size = 14 }: { engine: Engine; size?: number }) {
  if (engine === "mock") return <Icon name="flask" size={size} />;
  const common = { width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": true as const, className: "engine-mark " + engine };
  if (engine === "claude") return <svg {...common} fill="currentColor">
    <path d="M12 2l1.6 6.2L19 5l-3.2 5.4L22 12l-6.2 1.6L19 19l-5.4-3.2L12 22l-1.6-6.2L5 19l3.2-5.4L2 12l6.2-1.6L5 5l5.4 3.2z" /></svg>;
  if (engine === "codex") return <svg {...common} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="2.2" /><ellipse cx="12" cy="12" rx="9" ry="4" />
    <ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(60 12 12)" /><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(120 12 12)" /></svg>;
  return <svg {...common} fill="currentColor">
    <path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10z" /></svg>;
}

/** An engine's mark in a ring that fills with how much of its limit is used (the real app's usage ring); a dashed ring: no reading yet. */
export function UsageRing({ engine, used, size = 22, percent: showPercent = false }: {
  engine: Engine; used?: number; size?: number; percent?: boolean;
}) {
  const r = 17, c = 2 * Math.PI * r;
  const percent = used === undefined ? undefined : Math.round(used * 100);
  return <span className="usage-ring" data-engine={engine} data-known={used !== undefined} style={{ width: size, height: size }}>
    <svg className="ring" viewBox="0 0 40 40" aria-hidden="true">
      <circle className="track" cx="20" cy="20" r={r} />
      {used !== undefined && <circle className="arc" cx="20" cy="20" r={r} strokeDasharray={`${c * used} ${c}`} />}
    </svg>
    <EngineMark engine={engine} size={Math.max(9, Math.round(size * .5))} />
    {showPercent && percent !== undefined && <b>{percent}%</b>}
  </span>;
}

export type EngineSelection = { model?: PilotEngineModel; effort?: PilotEffort };

/** The reasoning levels in the page's language (the shared EFFORTS keep the English labels for the v3 settings). */
const effortWords: Record<PilotEffort, string> = { low: "低", medium: "中", high: "高", xhigh: "極高", max: "最高" };
export const effortLabel = (effort?: PilotEffort | null) => effort ? effortWords[effort] : undefined;
export const localEfforts = <T extends { id: PilotEffort }>(levels: readonly T[]) =>
  levels.map(({ id }) => ({ id, label: effortWords[id] }));

export function useEngineModels(engine: ComposerEngine | undefined, online: boolean) {
  const { post } = usePilotActions();
  const [catalog, setCatalog] = useState<{ engine: ComposerEngine; rows: PilotEngineModel[] }>();
  const [unavailable, setUnavailable] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!online || !engine) return;
    setUnavailable(false);
    setCatalog(undefined);
    let active = true;
    void post({ type: "engineModels", engine }).then((result) => {
      if (!active) return;
      const parsed = result.ok ? pilotEngineModels.safeParse(result.value) : undefined;
      if (parsed?.success) setCatalog({ engine, rows: parsed.data });
      else setUnavailable(true);
    }, () => { if (active) setUnavailable(true); });
    return () => { active = false; };
  }, [engine, online, post, attempt]);

  return { rows: catalog?.engine === engine ? catalog?.rows : undefined, unavailable, retry: () => retry(attempt + 1) };
}

/** An engine's models as a list and its reasoning level as a dropdown (UI-03: the current value and ▾). */
export function EngineOptions({ engine, choice, choose, online }: {
  engine: ComposerEngine; choice?: EngineSelection; choose(value: EngineSelection): void; online: boolean;
}) {
  const { rows, unavailable, retry } = useEngineModels(engine, online);
  const selected = rows?.find(({ id }) => id === choice?.model?.id) ?? choice?.model;
  const models = rows ?? [];
  const options = selected && !models.some(({ id }) => id === selected.id) ? [selected, ...models] : models;
  const levels = EFFORTS.filter(({ id }) => selected?.efforts.includes(id) && (id !== "max" || engine === "claude"));
  const effort = levels.some(({ id }) => id === choice?.effort) ? choice?.effort : undefined;
  function modelButton(label: string, model?: PilotEngineModel) {
    const checked = model?.id === selected?.id;
    const kept = checked ? effort : undefined;
    return <button key={model?.id ?? ""} type="button" role="radio" aria-checked={checked}
      onClick={() => choose({ model, effort: kept })}>
      <span title={label}>{label}</span>{checked && <Icon name="check" size={13} />}
    </button>;
  }
  return <div className="cx-engine-options" role="group" aria-label={engineNames[engine] + " 模型設定"}>
    <div className="cx-model-list" role="radiogroup" aria-label="模型">
      {modelButton("預設模型")}
      {options.map((model) => modelButton(model.name, model))}
    </div>
    {(!online || unavailable || !rows?.length) && <div className="cx-catalog-status">
      <span role="status">{!online ? "離線" : unavailable ? "無法取得可選模型。" : rows ? "沒有可選模型。" : "正在載入模型…"}</span>
      {online && (unavailable || rows?.length === 0) && <button type="button" aria-label="重試載入模型"
        title="重試載入模型" onClick={retry}><Icon name="refresh" size={13} /></button>}
    </div>}
    {levels.length > 0 && <label className="cx-effort">
      <span>推理強度</span>
      <span className="select-compact">
        <select aria-label="推理強度" value={effort ?? ""}
          onChange={(event) => choose({ model: selected, effort: levels.find(({ id }) => id === event.target.value)?.id })}>
          <option value="">預設</option>
          {localEfforts(levels).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
        </select><Icon name="chevronDown" size={11} />
      </span>
    </label>}
  </div>;
}

/** Close a popover on a press outside `root` or on Escape (which then returns focus to the popover's trigger). */
export function useDismiss(open: boolean, root: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      root.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus();
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, root, close]);
}

/**
 * One 32 px button for the engine that answers (its mark in its usage ring, the model and level), opening one menu: the bot's
 * enabled engines with their usage (a click switches and brings back that engine's remembered model and level; the side icon
 * hands the draft to a worker on that engine), then the chosen engine's models and level. Every engine stays one click away
 * (UI-04): the gear opens Settings → 模型與 Worker, where the bot's engines are turned on and off.
 */
export function EnginePicker({ engine, engines = pilotComposerEngines, usage, choice, disabled, online, dispatch, open, setOpen, pick, choose,
  dispatchTo, manage }: {
  engine?: ComposerEngine; engines?: readonly ComposerEngine[]; usage?: PilotSnapshot["engineUsage"]; choice?: EngineSelection;
  disabled: boolean; online: boolean; dispatch: boolean; open: boolean; setOpen(open: boolean): void;
  pick(engine: ComposerEngine): void; choose(engine: ComposerEngine, selection: EngineSelection): void;
  /** Switch to dispatch with this engine (shown while the composer sends to the main bot). */
  dispatchTo?(engine: ComposerEngine): void;
  /** Open the settings page where the bot's engines are turned on and off. */
  manage?(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useCallback(() => setOpen(false), [setOpen]);
  useDismiss(open, root, close);
  const level = effortLabel(choice?.effort);
  const used = engine && usage?.[engine];
  const summary = engine ? `${engineNames[engine]}：${used === undefined ? "尚無用量資料" : "已用 " + Math.round(used * 100) + "%"}` : "Core 預設引擎";
  const shown = pilotComposerEngines.filter((name) => engines.includes(name));
  return <div ref={root} className="cx-engines">
    <button type="button" className="cx-engine-trigger" disabled={disabled} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={open ? id : undefined} aria-label="引擎與模型" title={summary} onClick={() => setOpen(!open)}>
      {engine ? <UsageRing engine={engine} used={used} /> : <span className="cx-engine-auto"><Icon name="sparkles" size={13} /></span>}
      <span className="cx-engine-label">{engine ? choice?.model?.name ?? "預設模型" : "預設引擎"}{level && " · " + level}</span>
      <Icon name="chevronDown" size={11} />
    </button>
    {open && <div id={id} className="cx-menu cx-engine-menu" role="dialog" aria-label="引擎與模型">
      <div className="cx-menu-head">引擎
        {dispatch && shown.length > 1 && <span className="cx-menu-hint">⌥1–⌥{shown.length}</span>}
        {manage && <button type="button" className="cx-menu-manage" aria-label="管理這個 Bot 的引擎" title="管理這個 Bot 的引擎"
          onClick={() => { setOpen(false); manage(); }}><Icon name="gear" size={12} /></button>}
      </div>
      <div className="cx-engine-list" role="group" aria-label="引擎">
        {shown.map((name, index) => {
          const value = usage?.[name];
          const words = value === undefined ? "尚無用量資料" : "已用 " + Math.round(value * 100) + "%";
          return <div key={name} className="cx-engine-row">
            <button type="button" className="cx-engine" data-engine={name} aria-pressed={engine === name}
              aria-label={engineNames[name]} title={`${engineNames[name]}：${words}${dispatch ? `（⌥${index + 1}）` : ""}`}
              onClick={() => pick(name)}>
              <UsageRing engine={name} used={value} />
              <span className="cx-engine-name">{engineNames[name]}</span>
              <span className="cx-engine-usage">{value === undefined ? "—" : Math.round(value * 100) + "%"}</span>
            </button>
            {!dispatch && dispatchTo && <button type="button" className="cx-engine-dispatch" aria-label={`改用 ${engineNames[name]} 派工`}
              title={`改用 ${engineNames[name]} 派工`} onClick={() => dispatchTo(name)}><Icon name="workflow" size={13} /></button>}
          </div>;
        })}
      </div>
      {engine ? <EngineOptions key={engine} engine={engine} choice={choice} online={online}
        choose={(value) => choose(engine, value)} />
        : <p className="cx-menu-note">選一個引擎即可指定模型與推理強度；不選時由 Core 決定。</p>}
    </div>}
  </div>;
}

export interface DockPin {
  key: string; icon: IconName; /** the chip's short value */ label: string; /** the card's name */ title: string;
  tone?: "good" | "warning" | "bad"; spin?: boolean; body: ReactNode;
  /** The saved pin's id (plugin pins only; the system chips cannot be taken down). */
  frameId?: string;
}
/** A pin contribution a plugin offers: `create` saves a text pin and answers an error message, or nothing when it worked. */
export interface PinKind { id: string; title: string; create(text: string): Promise<string | undefined> }

export interface PinUi { open: readonly string[]; folded: readonly string[]; /** The "pin a card" menu is open. */ adding?: boolean }
export const noPinUi: PinUi = { open: [], folded: [] };
/** One card floats open at a time: opening another closes the one before. */
export const maxOpenPins = 1;

export function togglePin(ui: PinUi, key: string): PinUi {
  if (ui.open.includes(key)) return closePin(ui, key);
  return { open: [...ui.open, key].slice(-maxOpenPins), folded: ui.folded.filter((item) => item !== key) };
}
export function closePin(ui: PinUi, key: string): PinUi {
  return { open: ui.open.filter((item) => item !== key), folded: ui.folded.filter((item) => item !== key) };
}
export function foldPin(ui: PinUi, key: string): PinUi {
  return { ...ui, folded: ui.folded.includes(key) ? ui.folded.filter((item) => item !== key) : [...ui.folded, key] };
}
/** Open or close the "pin a card" menu; opening it puts the open card away (both float in the same place). */
export function addingPin(ui: PinUi, adding: boolean): PinUi {
  return adding ? { ...ui, open: [], adding } : { open: ui.open, folded: ui.folded };
}

function PinAddMenu({ kinds, online, close }: { kinds: readonly PinKind[]; online: boolean; close(): void }) {
  const [kind, setKind] = useState<string>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const chosen = kinds.find((item) => item.id === kind);
  const pinText = draft.trim();
  const pinTooLarge = !framePinTextFits(pinText);
  const menuProblem = chosen && pinTooLarge ? "釘選內容超過 2,048 位元組上限，請縮短文字。" : problem;
  async function save() {
    if (!chosen || !pinText || pinTooLarge || busy) return;
    setBusy(true);
    const error = await chosen.create(pinText);
    setBusy(false);
    if (error) setProblem(error);
    else close();
  }
  return <div className="cx-menu cx-pin-menu" role="menu" aria-label="釘選卡片">
    {chosen ? <>
      <div className="cx-menu-head"><Icon name="pin" size={13} />{chosen.title}</div>
      <textarea autoFocus rows={3} maxLength={1024} value={draft} placeholder="要釘選的內容" aria-label="要釘選的內容"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void save(); } }} />
      <div className="cx-menu-row">
        <button type="button" className="cx-menu-back" aria-label="返回" title="返回" onClick={() => { setKind(undefined); setProblem(undefined); }}>
          <Icon name="chevronLeft" size={13} /></button>
        <span className="grow" />
        <button type="button" className="cx-menu-save" disabled={!online || busy || !pinText || pinTooLarge}
          aria-label="釘選" title="釘選（⌘↩）"
          onClick={() => void save()}><Icon name="pin" size={13} />釘選</button>
      </div>
    </> : <>
      <div className="cx-menu-head">可釘選的卡片</div>
      {kinds.length ? kinds.map((item) => <button type="button" role="menuitem" key={item.id} disabled={!online}
        onClick={() => { setKind(item.id); setProblem(undefined); }}>{item.title}</button>)
        : <p className="cx-menu-note">還沒有外掛提供可釘選的卡片。</p>}
    </>}
    {menuProblem && <p className="cx-menu-note bad" role="alert">{menuProblem}</p>}
  </div>;
}

/** The icon on the composer's toolbar (and the floor row) that opens the "pin a card" menu. */
export function PinAddTool({ ui, change }: { ui: PinUi; change: (next: PinUi) => void }) {
  return <button type="button" className={"cx-tool" + (ui.adding ? " on" : "")} aria-expanded={!!ui.adding}
    aria-label="釘選卡片" title="釘選卡片" onClick={() => change(addingPin(ui, !ui.adding))}><Icon name="pin" size={14} /></button>;
}

/**
 * The pinned cards: a row of chips inside the composer's card (none, no row: it takes no room), the one open card floating
 * above the composer, and the "pin a card" menu `PinAddTool` opens. The page holds the open card across Surfaces.
 */
export function PinDock({ pins, kinds, ui, change, remove, online }: {
  pins: readonly DockPin[]; kinds: readonly PinKind[]; ui: PinUi; change: (next: PinUi) => void;
  /** Takes a plugin pin down; answers an error message, or nothing when it worked. */
  remove(pin: DockPin): Promise<string | undefined>; online: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  async function unpin(pin: DockPin) {
    if (busy) return;
    setBusy(true);
    const error = await remove(pin);
    setBusy(false);
    if (error) setProblem(error);
    else { setProblem(undefined); change(closePin(ui, pin.key)); }
  }
  const shown = ui.open.flatMap((key) => pins.find((pin) => pin.key === key) ?? []);
  useEffect(() => {
    if (!shown.length && !ui.adding) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (ui.adding) change(addingPin(ui, false));
      else change(closePin(ui, shown.at(-1)!.key));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  const lead = pins.filter((pin) => pin.key.startsWith("sys:"));
  const rest = pins.filter((pin) => !pin.key.startsWith("sys:"));
  const chip = (pin: DockPin) => <button type="button" key={pin.key} className={"cx-chip" + (ui.open.includes(pin.key) ? " on" : "")}
    data-tone={pin.tone} aria-expanded={ui.open.includes(pin.key)} title={pin.title + "：" + pin.label} aria-label={pin.title + "：" + pin.label}
    onClick={() => change(togglePin(ui, pin.key))}>
    {pin.spin ? <i className="cx-spin" /> : <span className="cx-chip-icon"><Icon name={pin.icon} size={13} />{pin.tone && <i className="cx-chip-dot" />}</span>}
    <span className="cx-chip-text">{pin.label}</span></button>;
  if (!pins.length && !ui.adding && !problem) return null;
  return <div className="cx-dock">
    {shown.length > 0 && <div className="cx-sheets">
      {shown.map((pin) => {
        const folded = ui.folded.includes(pin.key);
        return <section key={pin.key} className={"cx-sheet" + (folded ? " folded" : "")} aria-label={pin.title + "：" + pin.label}>
          <header className="cx-sheet-head"><Icon name={pin.icon} size={14} /><strong>{pin.title}</strong>
            <span className="cx-sheet-status" data-tone={pin.tone}>{pin.label}</span><span className="grow" />
            <button type="button" className="bar-icon" aria-label={folded ? "展開卡片" : "收合卡片"} title={folded ? "展開卡片" : "收合卡片"}
              aria-pressed={folded} onClick={() => change(foldPin(ui, pin.key))}><Icon name="chevronDown" size={13} /></button>
            {pin.frameId && <button type="button" className="bar-icon" disabled={!online || busy} aria-label="取消釘選" title="取消釘選"
              onClick={() => void unpin(pin)}><Icon name="trash" size={13} /></button>}
            <button type="button" className="bar-icon" aria-label="關閉卡片" title="關閉卡片" onClick={() => change(closePin(ui, pin.key))}>
              <Icon name="xmark" size={13} /></button></header>
          {!folded && <div className="cx-sheet-body">{pin.body}</div>}
        </section>;
      })}
    </div>}
    {ui.adding && <PinAddMenu kinds={kinds} online={online} close={() => change(addingPin(ui, false))} />}
    {(pins.length > 0 || problem) && <div className="cx-pins-row">
      {pins.length > 0 && <div className="cx-pins" role="toolbar" aria-label="釘選的卡片">
        {lead.map(chip)}
        {lead.length > 0 && rest.length > 0 && <span className="cx-div" />}
        {rest.map(chip)}
      </div>}
      {problem && <span className="cx-pin-problem" role="alert">{problem}</span>}
    </div>}
  </div>;
}

/** Request the same form submit the send button uses, once IME selection has finished. */
export function sendOnEnter(event: ReactKeyboardEvent<HTMLTextAreaElement>, composing: boolean) {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey ||
    composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return false;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.form?.requestSubmit();
  return true;
}

/**
 * The input box, one layer as the real app's `.composer` (Web/src/chat/02-composer-and-work.css): the pinned chips on top, the
 * text, then the toolbar with the send button. What floats above it (an open pin, a menu) is placed against this box.
 */
export function ComposerShell({ strip, onSubmit, children, tools, hint, error, send, mode }: {
  strip?: ReactNode; onSubmit: (event: FormEvent) => void; children: ReactNode; tools?: ReactNode; hint?: ReactNode;
  error?: ReactNode; send: ReactNode; mode?: "dispatch";
}) {
  return <form className={"cx" + (mode ? " " + mode : "")} onSubmit={onSubmit}>
    {strip}
    <div className="cx-input">{children}</div>
    <div className="cx-bar">
      {tools}
      <span className="grow" />
      {error}
      {hint && <span className="cx-hint">{hint}</span>}
      {send}
    </div>
  </form>;
}

export function SendButton({ label, icon, disabled }: { label: string; icon: "arrowUp" | "refresh" | "workflow"; disabled: boolean }) {
  return <button className="cx-send" aria-label={label} title={label} disabled={disabled}><Icon name={icon} size={16} /></button>;
}
