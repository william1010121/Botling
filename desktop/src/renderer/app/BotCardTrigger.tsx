import { BotCardButton } from "../BotCard";
import { botPanelProps, type BotPanelInput } from "./panel-props";

/**
 * "botling ▾": the bot card (the right panel's contents as a popover). `bare`: only the ▾ (after a sub bot's title, which already shows its
 * face and name).
 */
export function BotCardTrigger({ bare, open, onOpenChange, onPin, lang,
  ...input }: BotPanelInput & { bare: boolean; open: boolean; onOpenChange: (open: boolean) => void; onPin?: () => void; lang: string | null }) {
  return <BotCardButton {...botPanelProps(input)} lang={lang} open={open} onOpenChange={onOpenChange} onPin={onPin}>{bare ? <></> : undefined}</BotCardButton>;
}
