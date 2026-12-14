// What a satellite worker's run puts on the `peer:` stream (design P, card R11; workers.ts writes it, stream.ts appends
// it): each body cut to fit one entry (`PEER_ENTRY_BYTES`), and the smallest valid body of an entry for when even the
// cut one cannot be written (so one entry never takes the other writes of its transaction down with it).
import { PEER_ENTRY_BYTES } from "../../contract";
import type { PeerEntryItem } from "./stream";

/** Room for an entry's own fields around its body (stream, logId, seq, hlc, kind, hash, key, worker, run). */
const ENTRY_HEADER_BYTES = 2 * 1024;
export const BODY_BYTES = PEER_ENTRY_BYTES - ENTRY_HEADER_BYTES;
const CUT_MARK = "\n…[cut on the satellite: the text was longer than one peer entry]";
/** What an entry written in its smallest form says instead of its text. */
export const LEFT_OUT = "[left out on the satellite: this entry could not be written as it was; the satellite's worker ledger keeps the run]";

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** `text` cut so its JSON text is at most `budget` bytes (the cut is marked). */
export function cutText(text: string, budget: number): string {
  if (jsonBytes(text) <= budget) return text;
  let keep = Math.max(0, Math.floor(text.length * (budget / jsonBytes(text))) - CUT_MARK.length - 8);
  let cut = `${text.slice(0, keep)}${CUT_MARK}`;
  while (jsonBytes(cut) > budget && keep > 0) {
    keep = Math.floor(keep * 0.9);
    cut = `${text.slice(0, keep)}${CUT_MARK}`;
  }
  return cut;
}

type Holder = Record<string, unknown> | unknown[];
/**
 * A string this short is not cut: the cut mark is longer than what it would save. This also keeps the body's run
 * fields whole (`key` 64 characters, `worker` 36): a cut `key` would no longer name the run, nor pass the schema.
 */
const SHORT_STRING = 256;

/**
 * A JSON copy of `value` whose longest strings are cut (32 rounds at most) until it fits `budget` bytes; strings of at
 * most SHORT_STRING characters (the run fields among them) are never cut. It may still be over (very
 * many short strings): the stream write then falls back to `minimalBody` (workers.ts `flush`).
 */
export function fitBody(value: Record<string, unknown>, budget = BODY_BYTES): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  for (let round = 0; round < 32 && jsonBytes(copy) > budget; round++) {
    let longest: { holder: Holder; key: string | number; length: number } | null = null;
    const visit = (holder: Holder): void => {
      for (const [key, item] of Object.entries(holder)) {
        if (typeof item === "string") { if (!longest || item.length > longest.length) longest = { holder, key: Array.isArray(holder) ? Number(key) : key, length: item.length }; }
        else if (item && typeof item === "object") visit(item as Holder);
      }
    };
    visit(copy);
    const found = longest as { holder: Holder; key: string | number; length: number } | null;
    if (!found || found.length <= SHORT_STRING) break;
    const holder = found.holder as Record<string | number, unknown>;
    const text = String(holder[found.key]);
    const over = jsonBytes(copy) - budget;
    holder[found.key] = cutText(text, Math.max(64, jsonBytes(text) - over - 64));
  }
  return copy;
}

/**
 * The smallest valid body of `item`: its run (`key`, `worker`, `run`) and the fields its kind needs, its text replaced
 * by `LEFT_OUT` (CS-14: the satellite's worker ledger keeps the run; the primary sees that something was left out).
 */
export function minimalBody(item: PeerEntryItem): Record<string, unknown> {
  const body = item.body;
  const run = { key: body.key, worker: body.worker, run: body.run };
  switch (item.kind) {
    case "peer.event": {
      const event = (body.event ?? {}) as { type?: unknown };
      return { ...run, event: { type: String(event.type ?? "unknown").slice(0, 64), leftOut: LEFT_OUT } };
    }
    case "peer.report": return { ...run, outcome: body.outcome, text: LEFT_OUT };
    case "peer.note": return { ...run, kind: body.kind, name: "", message: LEFT_OUT, files: [] };
    case "peer.interrupted": return { ...run, reason: body.reason };
  }
}
