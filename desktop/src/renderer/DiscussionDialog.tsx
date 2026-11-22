import { Icon } from "./icons";
import { discussWords } from "./discuss-text";

/**
 * What the sub bot dialog says for a /discuss room (`CloseSubBotDialog`, `ephemeral`): three ways out. Cancel; keep the room's files
 * and close; delete them and close (its conversation archive stays either way). `onConfirm(deleteFiles)` is `subbot.close`'s `deleteFiles`.
 * No hooks: the dialog around it has the Escape key and the backdrop.
 */
export function DiscussionClose({ name, lang, onConfirm, onCancel }: { name: string; lang: string | null; onConfirm: (deleteFiles: boolean) => void; onCancel: () => void }) {
  const words = discussWords(lang);
  return (
    <>
      <h2 id="close-sub-bot-title">{words.closeTitle(name)}</h2>
      <p id="close-sub-bot-message">{words.closeBody}</p>
      <div className="dialog-buttons">
        <button type="button" className="dialog-cancel" data-choice="cancel" title={words.cancel} onClick={onCancel} autoFocus><Icon name="xmark" size={13} />{words.cancel}</button>
        <button type="button" className="dialog-primary" data-choice="keep" title={words.keepTip} onClick={() => onConfirm(false)}><Icon name="tray" size={13} />{words.keep}</button>
        <button type="button" className="dialog-destructive" data-choice="delete" title={words.deleteTip} onClick={() => onConfirm(true)}><Icon name="trash" size={13} />{words.delete}</button>
      </div>
    </>
  );
}
