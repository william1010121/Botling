// DEC-1: the fitted MessageView and a private, parent-bound residual make one persisted ChatRecord.
import { createHash } from "node:crypto";
import { z } from "zod";
import { BotId, MessageView, type ChoiceView, type StepView } from "../../contract/views";
import { isChatRecord, toSwiftDate, type ChatRecord } from "../../core/store/records";
import { canonicalJson } from "../../protocol/entries";
import { EntryHash, Seq } from "../../protocol/ids";

export interface MessageParent {
  botId: string;
  msgId: string;
  rev: number;
  /** The decoded, final fitted value of messages.body. */
  body: unknown;
}

const parentSchema = z.object({ botId: BotId, msgId: BotId, rev: Seq.min(1), body: MessageView });
type CheckedParent = z.infer<typeof parentSchema>;

// Persisted even when there are no residual fields. The envelope distinguishes a verified exact
// inverse from an identical-looking historical view for which we have no original.
const payloadSchema = z.strictObject({
  version: z.literal(1),
  parent: EntryHash,
  values: z.array(z.tuple([z.string(), z.unknown().nonoptional()])).optional(),
  absent: z.array(z.string()).optional(),
});

export type DecodedMessage =
  | { fidelity: "exact"; record: ChatRecord }
  // The view is readable with all its presentation data. Only the exact branch supplies a Core
  // record, so an old view cannot reopen choices, deliver a held answer, or revive an approval.
  | { fidelity: "view-only"; view: MessageView };

function checkedParent(parent: MessageParent): CheckedParent {
  const checked = parentSchema.safeParse(parent);
  if (!checked.success || checked.data.msgId !== checked.data.body.id) {
    throw new Error("Invalid message parent");
  }
  return checked.data;
}

function parentHash({ botId, msgId, rev, body }: CheckedParent): string {
  return createHash("sha256").update(canonicalJson([botId, msgId, rev, body])).digest("hex");
}

const isoTime = z.iso.datetime({ offset: true });

function swiftTime(time: string | null | undefined): number | undefined {
  if (time == null) return undefined;
  const ms = Date.parse(time);
  if (!Number.isFinite(ms)) return undefined;
  // Date.parse also accepts bare numbers and normalizes invalid dates. Allow the exact
  // toISOString() form (including extended years), plus other valid ISO datetimes.
  if (time !== new Date(ms).toISOString() && !isoTime.safeParse(time).success) return undefined;
  return toSwiftDate(ms);
}

function invertChoice({ label, recommended, detail, action }: ChoiceView) {
  return { label, recommended, ...(detail == null ? {} : { detail }), ...(action == null ? {} : { action }) };
}

function invertStep({ id, kind, title, failed, done, tool, detail, output, from, time }: StepView) {
  const at = swiftTime(time);
  return {
    id, kind, title, failed, done,
    ...(tool == null ? {} : { tool }),
    ...(detail == null ? {} : { detail }),
    ...(output == null ? {} : { output }),
    ...(from === undefined ? {} : { from }),
    ...(at === undefined ? {} : { at }),
  };
}

function inverse(view: MessageView): Map<string, unknown> {
  // Use the usual Core shape for normalized optionals. A queued view's selection and picks
  // may be a held answer, so any persisted originals come from the residual.
  const base = {
    id: view.id, role: view.role, text: view.text, date: swiftTime(view.time), state: view.state,
    choices: view.choices?.map(invertChoice),
    chosen: view.queued ? undefined : view.chosen ?? undefined,
    answer: view.queued ? undefined : view.answer ?? undefined,
    questions: view.questions?.map(({ question, multiple, options }) => ({ question, multiple, options: options.map(invertChoice) })),
    picks: view.queued ? undefined : view.picks?.map(({ options, other, skipped, notes }) => ({
      options, ...(other == null ? {} : { other }), ...(skipped ? { skipped } : {}), ...(notes === undefined ? {} : { notes }),
    })),
    ignoredAt: view.ignoredAt, notDelivered: view.notDelivered, permissionTool: view.approval?.tool,
    steps: view.steps?.map(invertStep), interrupted: view.interrupted, engine: view.engine,
    attachments: view.attachments?.map(({ url, kind }) => ({ url, kind })),
    replyTo: view.replyTo ?? undefined, replyPreview: view.replyPreview ?? undefined,
    reactions: view.reactions, to: view.to, via: view.via, seenBy: view.seenBy,
    decisionID: view.decisionId, sourceID: view.sourceId, turnID: view.turnId ?? undefined,
  };
  // Displays, worker cards, chart overlays, step image paths and extension keys need the
  // raw record. Their views can be decorated with library, filesystem, or live state.
  return new Map(Object.entries(base).filter(([, value]) => value !== undefined));
}

const identityKeys = new Set(["id", "role"]);
const requiredKeys = ["id", "role", "text", "date"];
const requiredKeySet = new Set(requiredKeys);

function parsedJSON(text: string, error: string): unknown {
  try { return JSON.parse(text); } catch { throw new Error(error); }
}

/** Compare fields as persisted JSON. Own-key presence is significant, including null and empty values. */
function matchesField(base: Map<string, unknown>, name: string, value: unknown): boolean {
  return base.has(name) && (base.get(name) === value || canonicalJson(base.get(name)) === canonicalJson(value));
}

/** Build from the original Core record (or a verified migration source), after fitting the v1 view. */
export function encodeMessagePayload(parent: MessageParent, original: ChatRecord): string {
  const checked = checkedParent(parent);
  let stored: unknown;
  // Match the existing chat store's JSON.stringify behavior, including elision of undefined keys.
  try { stored = JSON.parse(JSON.stringify(original)); } catch { throw new Error("Message record is not JSON"); }
  const base = inverse(checked.body);
  if (!isChatRecord(stored) || !requiredKeys.every((key) => Object.hasOwn(stored, key))
      || stored.id !== checked.msgId || stored.role !== checked.body.role) {
    throw new Error("Message record does not match its parent");
  }
  const saved = new Map(Object.entries(stored));
  const values = [...saved.keys()].sort().flatMap((name) => {
    const value = saved.get(name);
    return matchesField(base, name, value) ? [] : [[name, value]];
  });
  const absent = [...base.keys()].filter((name) => !saved.has(name)).sort();
  return canonicalJson({
    version: 1, parent: parentHash(checked),
    ...(values.length ? { values } : {}), ...(absent.length ? { absent } : {}),
  });
}

/** The payload comes from private local storage. Its binding detects a stale or mismatched parent. */
export function decodeStoredMessage(parent: MessageParent, payload?: string | null): DecodedMessage {
  const checked = checkedParent(parent);
  if (payload == null) return { fidelity: "view-only", view: checked.body };
  const parsed = payloadSchema.safeParse(parsedJSON(payload, "Invalid message payload"));
  if (!parsed.success) throw new Error("Invalid message payload");
  if (parsed.data.parent !== parentHash(checked)) throw new Error("Message payload does not match its parent");

  const fields = inverse(checked.body);
  const replaced = new Set<string>();
  for (const [name, value] of parsed.data.values ?? []) {
    if (identityKeys.has(name) || replaced.has(name)) throw new Error("Invalid message payload replacement");
    replaced.add(name);
    fields.set(name, value);
  }
  for (const name of parsed.data.absent ?? []) {
    if (requiredKeySet.has(name) || replaced.has(name) || !fields.delete(name)) {
      throw new Error("Invalid message payload absence");
    }
  }
  // Define own data properties, including extension keys such as "__proto__".
  const record = Object.fromEntries(fields);
  if (!isChatRecord(record)) throw new Error("Invalid reconstructed message record");
  return { fidelity: "exact", record };
}
