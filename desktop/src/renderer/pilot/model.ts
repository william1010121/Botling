import {
  pilotBots, pilotInput, pilotPlugins, pilotSnapshot, type PilotBridge, type PilotMachineEvent, type PilotInput,
  type PilotAttachment, type PilotFrameRecord, type PilotMessage, type PilotResult, type PilotSnapshot,
} from "../../contract/pilot";
import type { z } from "zod";

type View = {
  online: boolean;
  surfaces: boolean;
  surfaceRevision: number;
  railRevision: number;
  bots: z.infer<typeof pilotBots>;
  plugins: z.infer<typeof pilotPlugins>;
  selected?: string;
  snapshot?: PilotSnapshot;
  history: PilotMessage[];
  olderCards: PilotFrameRecord[];
  olderAttachments: PilotAttachment[];
  before: number | null;
  error?: number;
};

export class PilotModel {
  #view: View = { online: false, surfaces: false, surfaceRevision: 0, railRevision: 0,
    bots: [], plugins: [], history: [], olderCards: [], olderAttachments: [], before: null };
  #listeners = new Set<() => void>();
  #generation = 0;
  #revision = 0;
  #refreshing = false;
  #dirty = false;
  #pluginsDirty = false;
  #historyBusy = false;

  constructor(private readonly bridge: Pick<PilotBridge, "connect" | "post" | "subscribe">, readonly machineId = "local") {}

  get = () => this.#view;
  listen = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  connect(): () => void {
    const stop = this.bridge.subscribe(this.#onEvent);
    void this.bridge.connect(this.machineId).catch(() => this.#onEvent({ type: "offline", machineId: this.machineId }));
    return stop;
  }

  #set(patch: Partial<View>) {
    this.#view = { ...this.#view, ...patch };
    for (const listener of this.#listeners) listener();
  }

  #onEvent = (event: PilotMachineEvent) => {
    if (event.machineId !== this.machineId) return;
    if (event.type === "offline") {
      this.#revision++;
      this.#set({ online: false, plugins: [] });
      return;
    }
    if (event.type === "plugins") this.#set({ plugins: [] });
    if (event.type === "ready") this.#set({ online: true, surfaces: event.surfaces === true });
    if (event.type !== "changed" || event.projectIds.includes(this.#view.selected ?? "")) this.refreshSurfaces();
    if (event.type !== "changed" || event.projectIds.some((id) => id !== this.#view.selected)) {
      this.#set({ railRevision: this.#view.railRevision + 1 });
    }
    this.refresh(event.type === "ready" || event.type === "refresh" || event.type === "plugins");
  };

  select(id: string | undefined) {
    if (id === this.#view.selected) return;
    this.#generation++;
    this.#set({ selected: id, snapshot: undefined, history: [], olderCards: [], olderAttachments: [], before: null });
    this.refresh();
  }

  async post(input: PilotInput): Promise<PilotResult> {
    try { return await this.bridge.post(input, this.machineId); }
    catch { return { ok: false, status: 503 }; }
  }

  async older() {
    const { selected, before } = this.#view;
    if (!selected || before === null || !this.#view.online || this.#historyBusy) return;
    this.#historyBusy = true;
    const generation = this.#generation;
    const revision = this.#revision;
    try {
      const result = await this.post({ type: "snapshot", id: selected, before });
      const page = result.ok ? pilotSnapshot.safeParse(result.value) : undefined;
      if (generation !== this.#generation || revision !== this.#revision) return;
      if (page?.success) this.#set({
        history: [...page.data.messages, ...this.#view.history],
        olderCards: [...page.data.cards ?? [], ...this.#view.olderCards],
        olderAttachments: [...page.data.attachments ?? [], ...this.#view.olderAttachments], before: page.data.nextBefore,
      });
      else this.#set({ error: result.ok ? 502 : result.status });
    } finally {
      this.#historyBusy = false;
    }
  }

  refreshSurfaces() {
    this.#set({ surfaceRevision: this.#view.surfaceRevision + 1 });
  }

  refresh(plugins = false) {
    this.#dirty = true;
    this.#pluginsDirty ||= plugins;
    if (this.#view.online && !this.#refreshing) void this.#flush();
  }

  async #flush() {
    this.#refreshing = true;
    try {
      while (this.#dirty && this.#view.online) {
        this.#dirty = false;
        const plugins = this.#pluginsDirty;
        this.#pluginsDirty = false;
        const revision = this.#revision;
        const selection = this.#generation;
        const [bots, inventory] = await Promise.all([
          this.post({ type: "bots" }), plugins ? this.post({ type: "plugins" }) : undefined,
        ]);
        if (revision !== this.#revision) continue;
        if (inventory?.ok) {
          const parsed = pilotPlugins.safeParse(inventory.value);
          if (parsed.success) this.#set({ plugins: parsed.data });
        }
        if (!bots.ok) { this.#set({ error: bots.status }); continue; }
        const choices = pilotBots.safeParse(bots.value);
        if (!choices.success) { this.#set({ error: 502 }); continue; }
        this.#set({ bots: choices.data, error: inventory && !inventory.ok ? inventory.status : undefined });
        if (selection !== this.#generation) continue;
        if (!choices.data.some(({ id }) => id === this.#view.selected)) this.select(choices.data[0]?.id);
        const selected = this.#view.selected;
        if (!selected) continue;
        const generation = this.#generation;
        const result = await this.post({ type: "snapshot", id: selected });
        if (generation !== this.#generation || revision !== this.#revision) continue;
        if (!result.ok) { this.#set({ error: result.status }); continue; }
        const snapshot = pilotSnapshot.safeParse(result.value);
        if (!snapshot.success) { this.#set({ error: 502 }); continue; }
        const previous = this.#view.snapshot;
        const newIds = new Set(snapshot.data.messages.map(({ id }) => id));
        const history = [...this.#view.history, ...(previous?.messages ?? [])].filter(({ id }) => !newIds.has(id));
        const gap = previous?.messages.length && !previous.messages.some(({ id }) => newIds.has(id));
        const before = !previous || gap || !this.#view.history.length ? snapshot.data.nextBefore : this.#view.before;
        const olderCards = [...this.#view.olderCards, ...(previous?.cards ?? [])]
          .filter(({ messageId }) => messageId !== null && !newIds.has(messageId));
        const olderAttachments = [...this.#view.olderAttachments, ...(previous?.attachments ?? [])]
          .filter(({ messageId }) => !newIds.has(messageId));
        this.#set({ snapshot: snapshot.data, history, olderCards, olderAttachments, before });
      }
    } finally {
      this.#refreshing = false;
    }
  }
}

export class PilotWrites {
  #drafts = new Map<string, string | undefined>();
  #pending = new Map<string, PilotInput>();
  #busy = new Set<string>();
  #listeners = new Set<() => void>();
  #revision = 0;

  revision = () => this.#revision;
  listen = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  #notify() {
    this.#revision++;
    for (const listener of this.#listeners) listener();
  }

  #storageKey(key: string) { return "pilot:draft:" + this.machineId + ":" + key; }

  #read(key: string) {
    try { return this.storage?.().getItem(this.#storageKey(key)) ?? undefined; }
    catch { return undefined; }
  }

  #save(key: string, value?: string) {
    try {
      const storage = this.storage?.();
      if (value === undefined) storage?.removeItem(this.#storageKey(key));
      else storage?.setItem(this.#storageKey(key), value);
    } catch { return; /* Keep editing and retrying in memory if session storage is unavailable. */ }
  }

  draft(key: string) { return this.#drafts.has(key) ? this.#drafts.get(key) : this.#read(key); }

  setDraft(key: string, value: string, fallback: string) {
    const draft = value === fallback ? undefined : value;
    this.#drafts.set(key, draft);
    this.#save(key, draft);
    this.#notify();
  }

  busy(key: string) { return this.#busy.has(key); }

  constructor(
    private readonly model: Pick<PilotModel, "post" | "refresh"> & Partial<Pick<PilotModel, "refreshSurfaces">>,
    private readonly machineId = "local",
    private readonly storage?: () => Pick<Storage, "getItem" | "setItem" | "removeItem">,
  ) {}

  pending(key: string) {
    const inMemory = this.#pending.get(key);
    if (inMemory) return inMemory;
    if (!/^(send|dispatch):/.test(key)) return;
    const saved = this.#read("pending:" + key);
    if (!saved) return;
    try {
      const parsed = pilotInput.safeParse(JSON.parse(saved));
      if (!parsed.success) return;
      const input = parsed.data;
      if ((input.type === "send" || input.type === "dispatch") && key === input.type + ":" + input.id) return input;
    } catch { return undefined; }
  }

  async run(key: string, input: () => PilotInput): Promise<PilotResult | undefined> {
    if (this.#busy.has(key)) return;
    const command = this.pending(key) ?? input();
    const composer = (command.type === "send" || command.type === "dispatch") && key === command.type + ":" + command.id;
    if (composer) this.#save("pending:" + key, JSON.stringify(command));
    this.#pending.set(key, command);
    this.#busy.add(key);
    this.#notify();
    try {
      const result = await this.model.post(command);
      if (result.ok || (result.status >= 400 && result.status < 500)) {
        this.#pending.delete(key);
        if (composer) {
          this.#save("pending:" + key);
          if (result.ok) this.setDraft(key, "", "");
        }
      }
      if (result.ok || result.status === 409) {
        this.model.refreshSurfaces?.();
        this.model.refresh();
      }
      return result;
    } finally {
      this.#busy.delete(key);
      this.#notify();
    }
  }
}
