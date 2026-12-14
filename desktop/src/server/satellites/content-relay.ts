// The primary's relay of preview bytes from a satellite folder to this machine's window (design P "Byte path", card
// R18): the window asks `satellites.content.read` (local window only: scope `admin`, and the session refuses it from any
// other session, `LOCAL_REQS`); the relay asks the satellite `peer.content.read` on its peer link (R09) and answers with
// the satellite's `{ data, size }` (R17).
//
// - A content id is only (satellite id, folder id, relative path): every part is checked here again (CS-12), the
//   satellite id and the folder id as path parts (/^[A-Za-z0-9_-]{1,64}$/), the path by R17's rule (`PeerRelativePath`
//   and no name `app_read` protects, `protectedPath`). No absolute path and no `..` can be named; the satellite checks the path again where it reads (R17, CS-17).
// - Only a satellite that is set up (`ready` in the registry) and whose link is `live` and offers `contentRead` and that folder
//   id is asked; this is checked when the read is asked and again when it leaves the queue (CS-02).
// - At most `SATELLITE_READS_IN_FLIGHT` (4) reads per satellite are in flight on its link; more wait in a bounded queue
//   (`QUEUE_MAX`; beyond it a read is refused, never kept). Other peer requests and the `peer:` stream never wait for
//   these slots: each read is one `req` whose answer the satellite sends as `res.part`s of at most a frame each, so
//   frames of the stream and of other answers go between them on the link (head-of-line).
// - `cancel(read)` drops the preview's waiting reads and ends its in-flight ones at once (the link forgets them, their
//   late parts are dropped unbuffered): the slots are free for the next preview. The satellite has no read cancel; a
//   cancelled read it already started still finishes there and its answer is dropped here (named shortcut, CS-19). It
//   stays bounded: each read is at most 256 KiB, and the satellite runs at most `PEER_READS_RUNNING_MAX` (16) reads at
//   once and refuses more (peer/content.ts), so a preview opened and cancelled in a loop cannot pile work up there.
// - The answer is checked against the ask: no more bytes than asked, none past the size the satellite reported.
import type { z } from "zod";
import { ContractError, type Command, type ErrorCode } from "../../contract";
import { PEER_READ_MAX_BYTES, PeerFolderId, PeerReadResult, PeerRelativePath } from "../../contract/peer";
import { SATELLITE_READS_IN_FLIGHT, SatelliteKey, SatelliteReadId } from "../../contract/satellites";
import { protectedPath } from "../../core/app-tools/read";
import { PeerLinkError, type PeerOffers } from "./link";

/** How many reads of one satellite may wait for a slot; more are refused. */
export const QUEUE_MAX = 64;
/** How long one relayed read may take on the satellite's link. */
export const READ_TIMEOUT_MS = 30_000;

export type ContentReadCommand = Extract<Command, { type: "satellites.content.read" }>;

/** What the relay needs of a satellite's peer link (`PeerLink`). */
export interface ReadLink {
  /** The link's state; only `live` is asked (anything else is a fast refusal; in-flight reads end `lost`). */
  readonly state: { readonly kind: string };
  offers(): PeerOffers;
  request<T>(cmd: Command, result: z.ZodType<T>, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
}

export interface ContentRelayOptions {
  /** The satellite's live link, or undefined (not linked). */
  link: (satelliteId: string) => ReadLink | undefined;
  /** The satellite is set up and not removed (registry state `ready`). */
  ready: (satelliteId: string) => boolean;
  inFlight?: number;
  queueMax?: number;
  timeoutMs?: number;
}

interface Job {
  readonly satelliteId: string;
  readonly read: string;
  readonly cmd: ContentReadCommand;
  readonly controller: AbortController;
  resolve(value: PeerReadResult): void;
  reject(error: Error): void;
}

interface Lane { readonly running: Set<Job>; readonly waiting: Job[] }

const refused = (code: ErrorCode, why: string) => new ContractError(code, `satellites.content.read refused: ${why}`);
const ANSWER_CODES: ReadonlySet<string> = new Set(["bad_request", "forbidden", "not_found"]);

export class SatelliteContentRelay {
  private readonly lanes = new Map<string, Lane>();
  private readonly inFlightMax: number;
  private readonly queueMax: number;

  constructor(private readonly options: ContentRelayOptions) {
    this.inFlightMax = options.inFlight ?? SATELLITE_READS_IN_FLIGHT;
    this.queueMax = options.queueMax ?? QUEUE_MAX;
  }

  /** Reads in flight to that satellite now. */
  inFlight(satelliteId: string): number { return this.lanes.get(satelliteId)?.running.size ?? 0; }
  /** Reads of that satellite waiting for a slot. */
  waiting(satelliteId: string): number { return this.lanes.get(satelliteId)?.waiting.length ?? 0; }

  /** Why this read may not be asked now (null: it may). Made when asked and again when it leaves the queue (CS-02). */
  private refusal(cmd: ContentReadCommand): ContractError | null {
    if (!SatelliteKey.safeParse(cmd.satelliteId).success) return refused("bad_request", "not a satellite id");
    if (!PeerFolderId.safeParse(cmd.folder).success) return refused("bad_request", "not a folder id");
    if (!PeerRelativePath.safeParse(cmd.path).success) return refused("bad_request", "not a relative path inside the folder");
    if (protectedPath(cmd.path)) return refused("forbidden", "a protected name");
    if (!SatelliteReadId.safeParse(cmd.read).success) return refused("bad_request", "not a read id");
    if (!Number.isSafeInteger(cmd.offset) || cmd.offset < 0) return refused("bad_request", "not an offset");
    if (!Number.isSafeInteger(cmd.length) || cmd.length < 1 || cmd.length > PEER_READ_MAX_BYTES) return refused("bad_request", `a length of 1 to ${PEER_READ_MAX_BYTES} bytes`);
    if (!this.options.ready(cmd.satelliteId)) return refused("not_found", "no such satellite set up");
    const link = this.options.link(cmd.satelliteId);
    if (!link || link.state.kind !== "live") return refused("conflict", "the satellite is not linked");
    const offers = link.offers();
    if (!offers.contentRead) return refused("forbidden", "the satellite does not offer file reads");
    if (!offers.folders.some((folder) => folder.id === cmd.folder)) return refused("not_found", "no such allowed folder on that satellite");
    return null;
  }

  /** One read for the window: queued behind the satellite's in-flight slots, then asked on its link. */
  read(cmd: ContentReadCommand): Promise<PeerReadResult> {
    const why = this.refusal(cmd);
    if (why) return Promise.reject(why);
    let lane = this.lanes.get(cmd.satelliteId);
    if (!lane) { lane = { running: new Set(), waiting: [] }; this.lanes.set(cmd.satelliteId, lane); }
    if (lane.running.size >= this.inFlightMax && lane.waiting.length >= this.queueMax) {
      return Promise.reject(refused("conflict", "too many reads of that satellite are waiting"));
    }
    return new Promise<PeerReadResult>((resolve, reject) => {
      lane!.waiting.push({ satelliteId: cmd.satelliteId, read: cmd.read, cmd, controller: new AbortController(), resolve, reject });
      this.pump(cmd.satelliteId);
    });
  }

  /** Ends every waiting and in-flight read of this preview; their slots are free when this returns. */
  cancel(read: string): number {
    let cancelled = 0;
    for (const [satelliteId, lane] of this.lanes) {
      for (let i = lane.waiting.length - 1; i >= 0; i -= 1) {
        const job = lane.waiting[i]!;
        if (job.read !== read) continue;
        lane.waiting.splice(i, 1);
        job.reject(new ContractError("cancelled", "satellites.content.read cancelled"));
        cancelled += 1;
      }
      for (const job of [...lane.running]) {
        if (job.read !== read) continue;
        lane.running.delete(job);
        job.controller.abort();
        job.reject(new ContractError("cancelled", "satellites.content.read cancelled"));
        cancelled += 1;
      }
      this.pump(satelliteId);
    }
    return cancelled;
  }

  private pump(satelliteId: string): void {
    const lane = this.lanes.get(satelliteId);
    if (!lane) return;
    while (lane.running.size < this.inFlightMax && lane.waiting.length > 0) {
      const job = lane.waiting.shift()!;
      lane.running.add(job);
      void this.run(lane, job);
    }
    if (lane.running.size === 0 && lane.waiting.length === 0) this.lanes.delete(satelliteId);
  }

  private async run(lane: Lane, job: Job): Promise<void> {
    try {
      // Re-made where the read leaves: the satellite may have been removed, unlinked or lost the folder meanwhile.
      const why = this.refusal(job.cmd);
      if (why) throw why;
      const link = this.options.link(job.satelliteId)!;
      const { folder, path, offset, length } = job.cmd;
      const answer = await link.request<PeerReadResult>({ type: "peer.content.read", folder, path, offset, length } as Command, PeerReadResult, {
        timeoutMs: this.options.timeoutMs ?? READ_TIMEOUT_MS, signal: job.controller.signal,
      });
      const bytes = Buffer.byteLength(answer.data, "base64");
      if (bytes > length || (bytes > 0 && offset + bytes > answer.size)) throw refused("conflict", "the satellite's answer does not fit the read");
      job.resolve(answer);
    } catch (error) {
      job.reject(relayError(error));
    } finally {
      if (lane.running.delete(job)) this.pump(job.satelliteId);
    }
  }
}

/** A link failure as the window gets it: the satellite's own refusal keeps its code; the rest is `conflict`. */
function relayError(error: unknown): Error {
  if (error instanceof ContractError) return error;
  if (error instanceof PeerLinkError) {
    if (error.kind === "cancelled") return new ContractError("cancelled", "satellites.content.read cancelled");
    const code = error.kind === "answer" && error.code && ANSWER_CODES.has(error.code) ? error.code as ErrorCode : "conflict";
    return new ContractError(code, error.message.slice(0, 2_000));
  }
  return new ContractError("conflict", "satellites.content.read failed on the link");
}
