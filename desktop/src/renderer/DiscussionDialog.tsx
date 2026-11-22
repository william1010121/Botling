import { Icon } from "./icons";
import { discussWords } from "./discuss-text";

/**
 * What the sub bot dialog says for a /discuss room (`ephemeral`): three ways out. Cancel; keep the room's files and close; delete them
 * and close (its conversation record stays either way). `onConfirm(deleteFiles)` is `subbot.close`'s `deleteFiles`.
 * No hooks: the dialog around it has the Escape key and the backdrop. Cancel has the focus, never Delete.
 * A room that survived an app restart shows as an ordinary sub bot, closed with "Archive …" and the ordinary dialog (as built, no change).
 */
export function DiscussionClose({ name, lang, onConfirm, onCancel }: { name: string; lang: string | null; onConfirm: (deleteFiles: boolean) => void; onCancel: () => void }) {
  const words = discussWords(lang);
  return (
    <>
      <h2 id="close-sub-bot-title">{words.closeTitle(name)}</h2>
      <p id="close-sub-bot-message">{words.closeBody}</p>
      <div className="dialog-buttons">
        <button type="button" className="dialog-cancel dialog-with-icon" data-choice="cancel" title={words.cancel} onClick={onCancel} autoFocus><Icon name="xmark" size={13} />{words.cancel}</button>
        <button type="button" className="dialog-primary dialog-with-icon" data-choice="keep" title={words.keepTip} onClick={() => onConfirm(false)}><Icon name="tray" size={13} />{words.keep}</button>
        <button type="button" className="dialog-destructive dialog-with-icon" data-choice="delete" title={words.deleteTip} onClick={() => onConfirm(true)}><Icon name="trash" size={13} />{words.delete}</button>
      </div>
    </>
  );
}

/**
 * The inside of "Close the sub bot X?" (`CloseSubBotDialog` in Rail.tsx has the frame, the Escape key and the backdrop): the ordinary
 * sub bot's words, exactly as before (its agents go back to the bot that runs them; its confirm calls `onConfirm()` with no argument, so
 * no `deleteFiles` is ever sent), or a room's three choices. No hooks.
 */
export function CloseDialogBody({ name, ephemeral, lang, onConfirm, onCancel }: { name: string; ephemeral: boolean; lang: string | null; onConfirm: (deleteFiles?: boolean) => void; onCancel: () => void }) {
  if (ephemeral) return <DiscussionClose name={name} lang={lang} onConfirm={onConfirm} onCancel={onCancel} />;
  return (
    <>
      <h2 id="close-sub-bot-title">Close the sub bot "{name}"?</h2>
      <p id="close-sub-bot-message">Its agents go back to the bot that runs them; any that bot cannot take back, and any running on the sub bot itself, are stopped. Its chat stays in the project folder.</p>
      <div className="dialog-buttons">
        <button type="button" className="dialog-cancel" onClick={onCancel} autoFocus>Cancel</button>
        <button type="button" className="dialog-destructive" onClick={() => onConfirm()}>Close sub bot</button>
      </div>
    </>
  );
}
