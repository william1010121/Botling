// The engines' marks, one set for the chat: the ⚙ popover's rows (session-settings.ts) and the notes board's byline over each reply (messages.ts).
// The colour comes from the page's tokens (`--claude`, `--codex`; chat/05-compact.css), the name is the icon's tooltip (an icon, never "Cl / Cx / Ag").
export type EngineKey = "claude" | "codex" | "agy";

export const ENGINE_NAMES: Record<EngineKey, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };
export const ENGINE_ICONS: Record<EngineKey, string> = {
  claude: `<svg class="engine-icon claude" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l1.6 6.2L19 5l-3.2 5.4L22 12l-6.2 1.6L19 19l-5.4-3.2L12 22l-1.6-6.2L5 19l3.2-5.4L2 12l6.2-1.6L5 5l5.4 3.2z"/></svg>`,
  codex: `<svg class="engine-icon codex" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="2.2"/><ellipse cx="12" cy="12" rx="9" ry="4"/><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(120 12 12)"/></svg>`,
  agy: `<svg class="engine-icon agy" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10z"/></svg>`,
};

/** The engine a message says it came from ("claude", "codex", "agy"; the core may also write "antigravity"), or null for anything else. */
export function engineKey(value: unknown): EngineKey | null {
  if (value === "antigravity") return "agy";
  return value === "claude" || value === "codex" || value === "agy" ? value : null;
}

/** The mark as an element, with the engine's name as its tooltip and label. */
export function engineIcon(engine: EngineKey): HTMLElement {
  const holder = document.createElement("span");
  holder.className = "engine-mark";
  holder.title = ENGINE_NAMES[engine];
  holder.setAttribute("role", "img");
  holder.setAttribute("aria-label", ENGINE_NAMES[engine]);
  holder.dataset.engine = engine;
  holder.innerHTML = ENGINE_ICONS[engine];
  return holder;
}
