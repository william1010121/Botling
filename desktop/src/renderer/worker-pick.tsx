// The icon on a worker's row when its bot handed it off on a model or effort other than the bot's default for that engine
// (`SubagentRowView.pick`); its tooltip says what the bot chose and the default, e.g. "bot 指定：sonnet（預設 opus）".
import type { SubagentRowView } from "../contract";
import { Icon } from "./icons";

type RowPick = NonNullable<SubagentRowView["pick"]>;
type Choice = RowPick["default"];

const WORDS = {
  en: { chose: "Bot chose", preset: "default", effort: "effort", engine: "engine default" },
  "zh-Hant": { chose: "bot 指定", preset: "預設", effort: "強度", engine: "引擎預設" },
} as const;

/** Its tooltip: only the parts that differ (the model, the effort or both), the bot's then the default. */
export function pickTitle(pick: RowPick, lang: string | null | undefined): string {
  const zh = lang === "zh-Hant";
  const w = zh ? WORDS["zh-Hant"] : WORDS.en;
  const modelDiffers = (pick.model ?? "") !== (pick.default.model ?? "");
  const effortDiffers = (pick.effort ?? "") !== (pick.default.effort ?? "");
  const part = (choice: Choice) => [
    modelDiffers || !effortDiffers ? choice.model ?? w.engine : null,
    effortDiffers ? `${w.effort} ${choice.effort ?? w.engine}` : null,
  ].filter(Boolean).join(" · ");
  return zh ? `${w.chose}：${part(pick)}（${w.preset} ${part(pick.default)}）` : `${w.chose}: ${part(pick)} (${w.preset} ${part(pick.default)})`;
}

export function PickMark({ pick, lang, className }: { pick: SubagentRowView["pick"]; lang?: string | null; className: string }) {
  if (!pick) return null;
  const title = pickTitle(pick, lang);
  return <span className={className} role="img" title={title} aria-label={title}><Icon name="sliders" size={11} /></span>;
}
