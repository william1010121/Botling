// The read models a log entry changes (`messages` and `cards`, protocol v1 §7.3), kept in the same transaction as the
// entry, so a `snap` read at `streams.head` always matches the log.
// - messages: `seq` is where the line sits (the entry that added it), `rev` the entry that last changed it.
// - cards: a line with buttons (a question, a question group, a tool approval) is a card; `cardId` = its line id (the
//   2.x messageId), `rev` = the seq of the entry that last changed it, `state` "open" while it can be answered and
//   "closed" after (picked, answered, ignored, or waiting for a called-in bot). The §11.5 basis checks
//   (src/server/slots/basis.ts) read it: an answer to a closed card, or to a newer revision than the front end showed,
//   is refused with `changed`. A removed line takes its card with it. The revision compared is `decisionRev`: a reply's
//   line is patched every few seconds while its workers run (step counts, background tasks), which moves `rev` but
//   nothing the user decides on.
// The bot row (`bots`) and `lists` are written by their own owners (src/server/effects, src/server/botstore).
import { canonicalJson, interruptedLine, type Entry } from "../../protocol";
import type { MessageView } from "../../contract";
import type { Db } from "../store";

/** A line that is a card (it has buttons or questions to answer). */
export function isCard(message: MessageView): boolean {
  return !!message.choices?.length || !!message.questions?.length || !!message.approval;
}

/** Whether a card can still be answered (2.x `isOpenQuestion`, on the view). */
export function isOpenCard(message: MessageView): boolean {
  return isCard(message) && message.chosen == null && message.answer == null && message.ignoredAt == null && !message.queued;
}

/**
 * The parts of a line that only report on it. Everything else counts as what the user decides on, a field added later
 * too (fail closed).
 */
const DISPLAY_ONLY: ReadonlySet<string> = new Set<keyof MessageView>([
  "state", "steps", "backgroundTasks", "workerCards", "reactions", "seenBy", "previews", "chartOverlay", "specs",
]);
/** The same inside a component (`displays`): how its command's last run went. Its command, folder, Detail and data count. */
const RUN_STATE: ReadonlySet<string> = new Set(["status", "error", "ranAt"]);

const without = (value: object, drop: ReadonlySet<string>) => Object.fromEntries(Object.entries(value).filter(([key]) => !drop.has(key)));

function decisionKey(message: MessageView): string {
  const kept = without(message, DISPLAY_ONLY) as Partial<MessageView>;
  if (kept.displays) kept.displays = kept.displays.map((display) => without(display, RUN_STATE) as typeof display);
  return canonicalJson(kept);
}

/** Writes the card row of `line` as of entry `seq`. A row without a `decisionRev` yet keeps its `rev` as that. */
function writeCard(db: Db, botId: string, line: MessageView, seq: number): void {
  const old = db.prepare("SELECT rev, decisionRev, body FROM cards WHERE botId = ? AND cardId = ?").get(botId, line.id);
  const same = !!old && decisionKey(JSON.parse(String(old.body)) as MessageView) === decisionKey(line);
  db.prepare(
    "INSERT INTO cards (botId, cardId, rev, decisionRev, state, body) VALUES (?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT (botId, cardId) DO UPDATE SET rev = excluded.rev, decisionRev = excluded.decisionRev, state = excluded.state, body = excluded.body",
  ).run(botId, line.id, seq, same ? Number(old.decisionRev ?? old.rev) : seq, isOpenCard(line) ? "open" : "closed", canonicalJson(line));
}

export function applyReadModel(db: Db, entry: Entry): void {
  const body = entry.body as { botId?: string; message?: MessageView; messageId?: string };
  switch (entry.kind) {
    case "message.added":
    case "message.updated": {
      const message = body.message!;
      db.prepare(
        "INSERT INTO messages (botId, msgId, rev, seq, body) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (botId, msgId) DO UPDATE SET rev = excluded.rev, body = excluded.body",
      ).run(body.botId!, message.id, entry.seq, entry.seq, canonicalJson(message));
      if (isCard(message)) {
        writeCard(db, body.botId!, message, entry.seq);
      } else {
        db.prepare("DELETE FROM cards WHERE botId = ? AND cardId = ?").run(body.botId!, message.id);
      }
      return;
    }
    case "turn.interrupted": {
      // The reply line shows the interruption as the live path does (protocol/interrupted.ts), so a snap after the
      // restart matches what the window showed (M1 demo bug 5a). A reply that had no line yet stays without one.
      const interrupted = entry.body as { botId: string; turnId: string; messageId?: string; text: string };
      if (!interrupted.messageId) return;
      const row = db.prepare("SELECT body FROM messages WHERE botId = ? AND msgId = ?").get(interrupted.botId, interrupted.messageId);
      if (!row) return;
      const line = interruptedLine(JSON.parse(String(row.body)) as MessageView, interrupted, { id: interrupted.messageId, time: "" });
      db.prepare("UPDATE messages SET rev = ?, body = ? WHERE botId = ? AND msgId = ?").run(entry.seq, canonicalJson(line), interrupted.botId, interrupted.messageId);
      if (isCard(line)) writeCard(db, interrupted.botId, line, entry.seq);
      return;
    }
    case "message.removed":
      db.prepare("DELETE FROM messages WHERE botId = ? AND msgId = ?").run(body.botId!, body.messageId!);
      db.prepare("DELETE FROM cards WHERE botId = ? AND cardId = ?").run(body.botId!, body.messageId!);
      return;
    default:
      return;
  }
}
