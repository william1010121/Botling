// The card a message waits behind while a model or effort change waits for the head's own work to end (core
// `BotRestart.holdCard`). Its two ways out are drawn as icon buttons with a tooltip (docs/ui-design-rules.md UI-01): restart
// now (stops that work) and send now on the current settings (the restart still waits). A folder move has only the first.
// Any other page (an older one, a phone without this file) still shows the two choices as plain buttons with their labels.
import { cardButton, inlineCard } from "./inline-card";
import { t } from "./i18n";
import type { MessageView } from "./types";

/** The core's labels for the two ways out (`HOLD_RESTART_NOW`, `HOLD_SEND_NOW` in desktop/src/core/bot/restart.ts). */
export const HOLD_RESTART_NOW = "Restart now";
export const HOLD_SEND_NOW = "Send on current settings";

/** The app's own notice for a held message: its choices are exactly the ways out the core offers. */
export function isRestartHold(message: MessageView): boolean {
  if (message.role !== "notice" || !message.choices?.length || message.questions?.length) return false;
  const labels = message.choices.map((choice) => choice.label);
  return labels[0] === HOLD_RESTART_NOW && (labels.length === 1 || (labels.length === 2 && labels[1] === HOLD_SEND_NOW));
}

/** The card around the notice's drawn text (`body`), its ways out at its foot; a pick is sent once (`pick`), then both lock. */
export function restartHoldCard(message: MessageView, body: Node[], pick: ((index: number) => void) | null): HTMLElement {
  const open = !!message.open && !!pick;
  const buttons: HTMLButtonElement[] = [];
  let sent = false;
  const choose = (index: number) => () => {
    if (sent || !pick) return;
    sent = true;
    for (const button of buttons) button.disabled = true;
    pick(index);
  };
  buttons.push(cardButton({ kind: "danger", icon: "retry", label: t("restartHold.restartNow"), disabled: !open, onClick: choose(0) }));
  if (message.choices!.length > 1) {
    buttons.push(cardButton({ kind: "accent", icon: "send", label: t("restartHold.sendNow"), disabled: !open, onClick: choose(1) }));
  }
  buttons.forEach((button, index) => { button.dataset.choice = String(index); });
  const card = inlineCard({
    kind: "restart-hold", icon: "clock", title: t("restartHold.title"),
    state: open ? "pending" : "idle", statusText: t("restartHold.waiting"), body, buttons,
  });
  return card;
}
