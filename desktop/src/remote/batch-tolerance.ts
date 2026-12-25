// A botlingd of another build: which refused `batch` frames are taken anyway (daemon-port.ts `tolerateBatch`).
import { z } from "zod";
import { BATCH_ENTRIES_LIMIT, Entry, ENTRY_KINDS, EntryHash, Hlc, LogId, ProtocolEntryEvent, Seq, Slot, StreamId, type Message } from "../protocol";

const PROTOCOL_KINDS: ReadonlySet<string> = new Set(ProtocolEntryEvent.options.map((option) => option.shape.type.value));

/** An entry with its envelope checked as `Entry` does, its body only as an object (a contract body is not read). */
const LooseEntry = z.strictObject({
  stream: StreamId, logId: LogId, seq: Seq.min(1), hlc: Hlc,
  kind: z.string().min(1).max(64).refine((kind) => ENTRY_KINDS.has(kind), { message: "unknown entry kind" }),
  body: z.record(z.string(), z.unknown()), slot: Slot.optional(), hash: EntryHash,
});
const LooseBatch = z.strictObject({
  t: z.literal("batch"), stream: StreamId, logId: LogId, from: Seq.min(1), to: Seq.min(1), prevHash: EntryHash,
  entries: z.array(LooseEntry).min(1).max(BATCH_ENTRIES_LIMIT), more: z.boolean(),
});

const textDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * A `batch` this build's check refused, taken when its only faults are in contract event bodies (another build's
 * fields or values): the envelope, the batch's cover and order, and every protocol entry (command outcomes and skips,
 * which the link reads) are checked in full. Anything else, or any other message, is null (the session ends).
 */
export function tolerateBatch(frame: string | Uint8Array): (Message & { t: "batch" }) | null {
  let value: unknown;
  try { value = JSON.parse(typeof frame === "string" ? frame : textDecoder.decode(frame)); } catch { return null; }
  const parsed = LooseBatch.safeParse(value);
  if (!parsed.success) return null;
  const batch = parsed.data;
  if (batch.to - batch.from + 1 !== batch.entries.length) return null;
  for (const [index, entry] of batch.entries.entries()) {
    if (entry.stream !== batch.stream || entry.logId !== batch.logId || entry.seq !== batch.from + index) return null;
    if ("type" in entry.body) return null;
    if (PROTOCOL_KINDS.has(entry.kind) && !Entry.safeParse(entry).success) return null;
  }
  return batch as unknown as Message & { t: "batch" };
}

const noted = new Set<string>();
/** One log line per distinct text (a refused frame repeats once a second while botlingd keeps sending it). */
export function noteOnce(log: ((text: string) => void) | undefined, text: string): void {
  const line = text.replace(/[\u0000-\u001f\u007f]/g, " ");
  if (!log || noted.has(line) || noted.size > 200) return;
  noted.add(line);
  log(line);
}
