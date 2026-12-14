// Card R18 (design P, "Byte path"): `botling-content://s/<satellite>/<folder>/<path…>` in main's content protocol
// (src/main-v3/content-protocol.ts). The server link's `request` goes to the real primary relay
// (server/satellites/content-relay.ts) over a fake satellite link that answers as R17's `peer.content.read` does (bytes
// of a buffer, and its size). No window, no Electron; waits are on events (CS-08).
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ContractError, type Command } from "../../src/contract";
import { PEER_READ_MAX_BYTES } from "../../src/contract/peer";
import {
  CONTENT_SCHEME, ContentProtocol, parseSatelliteUrl, SATELLITE_FILE_CSP, satelliteContentUrl, type ContentLink,
} from "../../src/main-v3/content-protocol";
import { SatelliteContentRelay, type ContentReadCommand, type ReadLink } from "../../src/server/satellites";
import { PeerLinkError, type PeerOffers } from "../../src/server/satellites/link";
import { whenEmitted } from "../helpers/wait-d";

const KiB = 1024;
function bytes(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  let x = createHash("sha256").update(seed).digest();
  for (let at = 0; at < size; at += 32) { x.copy(out, at); x = createHash("sha256").update(x).digest(); }
  return out;
}

const OFFERS: PeerOffers = { folders: [{ id: "work", label: "work", path: "/home/u/work" }], engines: [], contentRead: true, approvals: false };

/** A satellite's link serving one file per path; `hold` keeps answers back until `release()`. */
class Satellite extends EventEmitter implements ReadLink {
  readonly state = { kind: "live" };
  files = new Map<string, Buffer>();
  hold = false;
  /** Answers reads past the first page with no bytes (a satellite that misreports): the window must not spin. */
  emptyAfterFirst = false;
  readonly asked: Array<{ offset: number; length: number; aborted: () => boolean }> = [];
  private held: Array<() => void> = [];
  /** Called before each answer: a test changes the file there. */
  onRead: (n: number) => void = () => undefined;
  offers(): PeerOffers { return OFFERS; }
  request<T>(cmd: Command, _result: unknown, opts: { signal?: AbortSignal } = {}): Promise<T> {
    const read = cmd as Extract<Command, { type: "peer.content.read" }>;
    return new Promise<T>((resolve, reject) => {
      opts.signal?.addEventListener("abort", () => reject(new PeerLinkError("cancelled", "cancelled")), { once: true });
      this.asked.push({ offset: read.offset, length: read.length, aborted: () => opts.signal?.aborted === true });
      // A window that keeps reading without progress is a failure here, not a hang (no test may spin).
      if (this.asked.length > 64) { reject(new PeerLinkError("answer", "too many reads", "bad_request")); return; }
      const answer = () => {
        this.onRead(this.asked.length);
        const file = this.files.get(read.path);
        if (!file) { reject(new PeerLinkError("answer", "peer.content.read refused: no such file", "not_found")); return; }
        const data = this.emptyAfterFirst && read.offset > 0 ? Buffer.alloc(0) : file.subarray(read.offset, read.offset + read.length);
        resolve({ data: data.toString("base64"), size: file.length } as T);
      };
      if (this.hold) this.held.push(answer); else answer();
      this.emit("progress");
    });
  }
  release(): void { for (const answer of this.held.splice(0)) answer(); }
  until(ready: () => boolean, what: string): Promise<void> { return whenEmitted(this, "progress", ready, { what }); }
}

function rig() {
  const satellite = new Satellite();
  const relay = new SatelliteContentRelay({ link: (id) => (id === "sat1" ? satellite : undefined), ready: () => true });
  const cancels: string[] = [];
  const reads: ContentReadCommand[] = [];
  const link: ContentLink = {
    content: async () => { throw new Error("not used"); },
    attachedServerId: () => "srv-primary",
    request: async (cmd) => {
      if (cmd.type === "satellites.content.cancel") { cancels.push(cmd.read); return { cancelled: relay.cancel(cmd.read) }; }
      if (cmd.type !== "satellites.content.read") throw new Error(`unexpected ${cmd.type}`);
      reads.push(cmd);
      // As FeLink rejects a refused req: the server's error rides as `wire`.
      return relay.read(cmd).catch((error: ContractError) => { throw Object.assign(new Error(error.message), { wire: error.toWire() }); });
    },
  };
  const protocol = new ContentProtocol({ link: () => link });
  return { satellite, relay, protocol, cancels, reads };
}

const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), bytes("pdf", 700 * KiB - 9)]);
const URL_PDF = satelliteContentUrl({ satelliteId: "sat1", folder: "work", path: "docs/report v2.pdf" });
const get = (url: string, headers: Record<string, string> = {}, init: RequestInit = {}) => new Request(url, { headers, ...init });

describe("R18: satellite content ids", () => {
  it("round-trips through the URL; every part is checked; nothing else parses", () => {
    expect(URL_PDF).toBe(`${CONTENT_SCHEME}://s/sat1/work/docs/report%20v2.pdf`);
    expect(parseSatelliteUrl(new URL(URL_PDF))).toEqual({ satelliteId: "sat1", folder: "work", path: "docs/report v2.pdf" });
    const bad = [
      `${CONTENT_SCHEME}://s/sat1/work`, // no path
      `${CONTENT_SCHEME}://s/sat.1/work/a.pdf`, // satellite id not a path part
      `${CONTENT_SCHEME}://s/sat1/w.rk/a.pdf`,
      `${CONTENT_SCHEME}://s/sat1/work/a%2Fb.pdf`, // a "/" hidden in an escape
      `${CONTENT_SCHEME}://s/sat1/work/a%2F..%2Fb.pdf`,
      `${CONTENT_SCHEME}://s/sat1/work/%2E%2E%2Fetc`,
      `${CONTENT_SCHEME}://s/sat1/work/a%00b`,
      `${CONTENT_SCHEME}://s/sat1/work/docs//a.pdf`,
      `${CONTENT_SCHEME}://s/sat1/work/a.pdf?x=1`,
      `${CONTENT_SCHEME}://s/${"s".repeat(65)}/work/a.pdf`,
      `${CONTENT_SCHEME}://s/sat1/work/${"a".repeat(4097)}`,
      `${CONTENT_SCHEME}://x/sat1/work/a.pdf`,
    ];
    for (const url of bad) expect(parseSatelliteUrl(new URL(url)), url).toBeNull();
  });

  it("a malformed id is 404 without a request; the pane's session never serves satellite files; no request method is offline", async () => {
    const r = rig();
    expect((await r.protocol.handle(get(`${CONTENT_SCHEME}://s/sat1/work/a%2Fb`))).status).toBe(404);
    expect((await r.protocol.handle(get(URL_PDF), "pane")).status).toBe(404);
    expect(r.reads).toEqual([]);
    const bare = new ContentProtocol({ link: () => ({ content: async () => { throw new Error("x"); }, attachedServerId: () => "s" }) });
    expect((await bare.handle(get(URL_PDF))).status).toBe(503);
  });
});

describe("R18: a PDF from a satellite folder loads by ranges", () => {
  it("serves Range requests (start, open end, suffix, whole) from ≤ 256 KiB reads with the bytes of the file", async () => {
    const r = rig();
    r.satellite.files.set("docs/report v2.pdf", PDF);
    // pdf.js: the first chunk.
    const head = await r.protocol.handle(get(URL_PDF, { range: "bytes=0-65535" }));
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe(`bytes 0-65535/${PDF.length}`);
    expect(head.headers.get("content-type")).toBe("application/pdf");
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    expect(head.headers.get("content-security-policy")).toBeNull(); // Chromium's viewer: no page policy on a PDF
    expect(Buffer.from(await head.arrayBuffer()).equals(PDF.subarray(0, 65536))).toBe(true);
    // A range across two pages (the probe page is reused, one more read).
    const before = r.satellite.asked.length;
    const mid = await r.protocol.handle(get(URL_PDF, { range: "bytes=200000-600000" }));
    expect(mid.status).toBe(206);
    expect(Buffer.from(await mid.arrayBuffer()).equals(PDF.subarray(200000, 600001))).toBe(true);
    expect(r.satellite.asked.slice(before).map((a) => a.offset)).toEqual([200000, 200000 + PEER_READ_MAX_BYTES]);
    expect(r.satellite.asked.every((a) => a.length <= PEER_READ_MAX_BYTES)).toBe(true);
    // The trailer (suffix) and the whole file.
    const tail = await r.protocol.handle(get(URL_PDF, { range: "bytes=-1024" }));
    expect(tail.headers.get("content-range")).toBe(`bytes ${PDF.length - 1024}-${PDF.length - 1}/${PDF.length}`);
    expect(Buffer.from(await tail.arrayBuffer()).equals(PDF.subarray(PDF.length - 1024))).toBe(true);
    const whole = await r.protocol.handle(get(URL_PDF));
    expect(whole.status).toBe(200);
    expect(Buffer.from(await whole.arrayBuffer()).equals(PDF)).toBe(true);
    // Past the end: 416, nothing streamed.
    expect((await r.protocol.handle(get(URL_PDF, { range: `bytes=${PDF.length}-` }))).status).toBe(416);
    expect(r.relay.inFlight("sat1")).toBe(0);
  });

  it("pdf.js-style parallel ranges keep at most 4 reads in flight to the satellite", async () => {
    const r = rig();
    r.satellite.files.set("docs/report v2.pdf", PDF);
    r.satellite.hold = true;
    const answers = Array.from({ length: 6 }, (_, i) => r.protocol.handle(get(URL_PDF, { range: `bytes=${i * 100 * KiB}-${i * 100 * KiB + 1023}` })));
    await r.satellite.until(() => r.satellite.asked.length === 4, "4 reads in flight");
    expect(r.relay.inFlight("sat1")).toBe(4);
    expect(r.relay.waiting("sat1")).toBe(2);
    r.satellite.hold = false;
    r.satellite.release();
    const done = await Promise.all(answers);
    for (const [i, response] of done.entries()) {
      expect(Buffer.from(await response.arrayBuffer()).equals(PDF.subarray(i * 100 * KiB, i * 100 * KiB + 1024))).toBe(true);
    }
    expect(r.satellite.asked.length).toBe(6);
  });

  it("a non-PDF file gets the sandbox page policy and its own type", async () => {
    const r = rig();
    r.satellite.files.set("a.png", bytes("png", 10));
    const path = satelliteContentUrl({ satelliteId: "sat1", folder: "work", path: "a.png" });
    const response = await r.protocol.handle(get(path));
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-security-policy")).toBe(SATELLITE_FILE_CSP);
    expect(SATELLITE_FILE_CSP).toMatch(/^sandbox; default-src 'none'/);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    // An extension that names an Object property is not a type (CS-01).
    r.satellite.files.set("a.constructor", bytes("odd", 10));
    const odd = await r.protocol.handle(get(satelliteContentUrl({ satelliteId: "sat1", folder: "work", path: "a.constructor" })));
    expect(odd.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("the satellite's refusal is a 404 (no detail); an unknown satellite too", async () => {
    const r = rig();
    expect((await r.protocol.handle(get(URL_PDF))).status).toBe(404); // no such file there
    const other = satelliteContentUrl({ satelliteId: "sat9", folder: "work", path: "a.pdf" });
    expect((await r.protocol.handle(get(other))).status).toBe(503); // not linked: offline
  });
});

describe("R18: a file that changes, a preview that is cancelled", () => {
  it("a read whose size differs from the first one's ends the body with an error, never other bytes; its reads are cancelled", async () => {
    const r = rig();
    r.satellite.files.set("docs/report v2.pdf", PDF);
    r.satellite.onRead = (n) => { if (n === 2) r.satellite.files.set("docs/report v2.pdf", Buffer.concat([PDF, Buffer.from("x")])); };
    const response = await r.protocol.handle(get(URL_PDF));
    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow(/changed on the satellite/);
    expect(r.cancels.length).toBe(1);
    expect(r.cancels[0]).toBe(r.reads[0]!.read);
  });

  it("a page with no bytes before the end ends the body with an error (no endless reads)", async () => {
    const r = rig();
    r.satellite.files.set("docs/report v2.pdf", PDF);
    r.satellite.emptyAfterFirst = true;
    const response = await r.protocol.handle(get(URL_PDF));
    await expect(response.arrayBuffer()).rejects.toThrow(/ended early/);
    expect(r.satellite.asked.length).toBe(2);
    expect(r.cancels.length).toBe(1);
  });

  it("dropping the body mid-file cancels the preview's reads and frees the slots (10 rounds)", async () => {
    const r = rig();
    r.satellite.files.set("docs/report v2.pdf", PDF);
    for (let round = 0; round < 10; round += 1) {
      const response = await r.protocol.handle(get(URL_PDF));
      const reader = response.body!.getReader();
      await reader.read(); // the probe page
      r.satellite.hold = true;
      const asked = r.satellite.asked.length;
      const pending = reader.read().catch(() => undefined);
      await r.satellite.until(() => r.satellite.asked.length === asked + 1, "the next page in flight");
      expect(r.relay.inFlight("sat1")).toBe(1);
      await reader.cancel();
      expect(r.cancels.length).toBe(round + 1);
      expect(r.relay.inFlight("sat1")).toBe(0);
      expect(r.satellite.asked.at(-1)!.aborted()).toBe(true);
      r.satellite.hold = false;
      r.satellite.release();
      await pending;
    }
  });

  it("aborting the request cancels its reads too; a finished response sends no cancel", async () => {
    const r = rig();
    r.satellite.files.set("docs/report v2.pdf", PDF);
    const done = await r.protocol.handle(get(URL_PDF, { range: "bytes=0-99" }));
    await done.arrayBuffer();
    expect(r.cancels).toEqual([]);
    const controller = new AbortController();
    const response = await r.protocol.handle(get(URL_PDF, {}, { signal: controller.signal }));
    const reader = response.body!.getReader();
    await reader.read();
    r.satellite.hold = true;
    const asked = r.satellite.asked.length;
    void reader.read().catch(() => undefined);
    await r.satellite.until(() => r.satellite.asked.length === asked + 1, "the next page in flight");
    controller.abort();
    expect(r.cancels.length).toBe(1);
    expect(r.relay.inFlight("sat1")).toBe(0);
  });

  it("R18 review: a request aborted while its first read waits cancels that read and frees its slot (10 rounds)", async () => {
    const r = rig();
    r.satellite.files.set("docs/report v2.pdf", PDF);
    r.satellite.hold = true;
    for (let round = 0; round < 10; round += 1) {
      const controller = new AbortController();
      const asked = r.satellite.asked.length;
      const answer = r.protocol.handle(get(URL_PDF, {}, { signal: controller.signal }));
      await r.satellite.until(() => r.satellite.asked.length === asked + 1, "the first read in flight");
      expect(r.relay.inFlight("sat1")).toBe(1);
      controller.abort();
      expect(r.cancels.length).toBe(round + 1);
      expect(r.relay.inFlight("sat1")).toBe(0);
      expect(r.satellite.asked.at(-1)!.aborted()).toBe(true);
      expect((await answer).ok).toBe(false);
    }
    r.satellite.hold = false;
    r.satellite.release();
    // A request already aborted asks nothing.
    const gone = new AbortController();
    gone.abort();
    const asked = r.satellite.asked.length;
    expect((await r.protocol.handle(get(URL_PDF, {}, { signal: gone.signal }))).ok).toBe(false);
    expect(r.satellite.asked.length).toBe(asked);
  });
});
