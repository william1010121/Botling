import type { BotView } from "../contract";

// The engines' marks, the same shapes as Web/src/engine-icons.ts (24-grid). The colour comes from the page's tokens
// (--claude, --codex, --purple); the engine's name is the tooltip (UI-01: a logo, never "Cl / Cx / Ag").
type Engine = BotView["heads"][number];
export const engineNames: Record<Engine, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };

export function EngineMark({ engine, size = 14 }: { engine: Engine; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": true as const, className: "engine-mark " + engine };
  if (engine === "claude") return <svg {...common} fill="currentColor">
    <path d="M12 2l1.6 6.2L19 5l-3.2 5.4L22 12l-6.2 1.6L19 19l-5.4-3.2L12 22l-1.6-6.2L5 19l3.2-5.4L2 12l6.2-1.6L5 5l5.4 3.2z" /></svg>;
  if (engine === "codex") return <svg {...common} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="2.2" /><ellipse cx="12" cy="12" rx="9" ry="4" />
    <ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(60 12 12)" /><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(120 12 12)" /></svg>;
  return <svg {...common} fill="currentColor">
    <path d="M12 2c.6 5.2 4.8 9.4 10 10-5.2.6-9.4 4.8-10 10-.6-5.2-4.8-9.4-10-10 5.2-.6 9.4-4.8 10-10z" /></svg>;
}
