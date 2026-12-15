// Botling 3's content path in main (M1 step 13, protocol v1 §9A.4, §9A.7): range answers identical to 2.x
// previewResponse (a shared property test), the entry as proof, a line's file served as it is now (no kept copy since
// 2026-12-15) and only as the file the server checked, "File deleted" and its probe, the wrapping of Electron's protocol
// calls, and no `file:` load for chat media or PDFs on the v3 path. No window, no Electron.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachmentURL, goneProbeURL, localMediaSource } from "../../src/contract/attachment-url";
import { goneReason, previewResponse, serveContentFile } from "../../src/server/content/serve-file";
import {
  CHAT_MEDIA_CSP, CONTENT_SCHEME, ContentProtocol, contentUrl, FileGrants, installContentProtocol,
  type ContentLink, type CustomSchemeLike, type ProtocolLike,
} from "../../src/main-v3/content-protocol";
import * as pdfV3 from "../../src/main-v3/browser-pdf-v3";
import { CONTENT_CHUNK_BYTES, type MessageOf, type StreamId } from "../../src/protocol";
import { ContentService, statSig, type LineLike } from "../../src/server/content";
import { ensureStream } from "../../src/server/log";
import { openServerStore, type ServerStore } from "../../src/server/store";
import { seeded } from "../helpers/prng";

const MiB = CONTENT_CHUNK_BYTES;
const root = join(__dirname, "../..");

function bytes(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  let x = createHash("sha256").update(seed).digest();
  for (let at = 0; at < size; at += 32) { x.copy(out, at); x = createHash("sha256").update(x).digest(); }
  return out;
}
async function answer(response: Response) {
  const headers: Record<string, string | null> = {};
  for (const name of ["content-type", "content-range", "content-length", "accept-ranges", "content-security-policy", "cache-control", "x-content-type-options"]) headers[name] = response.headers.get(name);
  const body = response.body ? Buffer.from(await response.arrayBuffer()) : null;
  return { status: response.status, headers, body: body ? createHash("sha256").update(body).digest("hex") + `:${body.length}` : null };
}
/** Reads a body until it ends or fails: the bytes that arrived and the error, if any. */
async function drain(response: Response): Promise<{ bytes: Buffer; error: unknown }> {
  const parts: Buffer[] = [];
  const reader = response.body!.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return { bytes: Buffer.concat(parts), error: null };
      parts.push(Buffer.from(value));
    }
  } catch (error) {
    return { bytes: Buffer.concat(parts), error };
  }
}
const fileOf = (path: string, type: string): MessageOf<"content.file"> => ({
  t: "content.file", req: "r", id: "sha256:" + "0".repeat(64), path, type, pin: "path", sig: statSig(path),
});

let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "botling-content-main-")); });
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

// -------------------------------------------------------------------------------------------------
describe("byte ranges: the content path answers exactly as previewResponse (shared property test)", () => {
  function ranges(size: number, next: () => number): Array<string | null> {
    const n = (max: number) => Math.floor(next() * (max + 1));
    const out: Array<string | null> = [null, "bytes=0-", "bytes=0-0", `bytes=${size}-`, `bytes=${Math.max(0, size - 1)}-`, "bytes=-1", `bytes=-${size + 10}`, "bytes=-0", "bytes=-", "bytes=5-2",
      `bytes=0-${size + 1000}`, "bytes=0-1,4-5", "items=0-1", "bytes= 0-1", "bytes=99999999999999999999-", `bytes=${MiB - 1}-${MiB}`, `bytes=${MiB}-`];
    for (let i = 0; i < 18; i++) {
      const a = n(size + 2);
      const b = n(size + 2);
      const pick = n(4);
      out.push(pick === 0 ? `bytes=${Math.min(a, b)}-${Math.max(a, b)}` : pick === 1 ? `bytes=${a}-` : pick === 2 ? `bytes=-${b}` : pick === 3 ? `bytes=${Math.max(a, b)}-${Math.min(a, b)}` : `bytes=${a}-${a + n(3 * MiB)}`);
    }
    return out;
  }

  it("status, headers and bytes match for a line's source file (GET and HEAD)", async () => {
    const next = seeded(13);
    const sizes = [0, 1, 2, 31, MiB - 1, MiB, MiB + 1, 3 * MiB + 12_345, 1 + Math.floor(next() * 2 * MiB)];
    let compared = 0;
    const statuses = new Set<number>();
    for (const size of sizes) {
      const path = join(scratch, `f-${size}.mp4`);
      const data = bytes(`s${size}`, size);
      writeFileSync(path, data);
      const files = [fileOf(path, "video/mp4")];
      for (const range of ranges(size, next)) {
        for (const method of ["GET", "HEAD"]) {
          const request = () => new Request("botling-chat://chat/attachment/x", { method, headers: range ? { range } : {} });
          const expected = await answer(await previewResponse(path, request(), { type: "video/mp4", follow: false, csp: CHAT_MEDIA_CSP }));
          expect([200, 206, 416], `${size} ${range}`).toContain(expected.status);
          statuses.add(expected.status);
          for (const file of files) {
            const got = await answer(await serveContentFile(file, request(), { csp: CHAT_MEDIA_CSP }));
            expect(got, `size ${size}, ${method} ${range ?? "(no range)"}`).toEqual(expected);
            compared += 1;
          }
        }
      }
    }
    expect([...statuses].sort()).toEqual([200, 206, 416]);
    expect(compared).toBeGreaterThan(sizes.length * 20);
  }, 60_000);
});

// -------------------------------------------------------------------------------------------------
describe("only the file the server checked is served", () => {
  it("a file replaced after the server's check answers 410 changed, never its bytes", async () => {
    const path = join(scratch, "a.mp4");
    writeFileSync(path, bytes("old", 2 * MiB));
    const file = fileOf(path, "video/mp4");
    const newer = bytes("new", 2 * MiB);
    writeFileSync(path, newer);
    const response = await serveContentFile(file, new Request("x:", { headers: { range: "bytes=0-" } }));
    expect(response.status).toBe(410);
    expect(goneReason(response)).toBe("changed");
    expect(Buffer.from(await response.arrayBuffer()).includes(newer.subarray(0, 64))).toBe(false);
  });

  it("a deleted file, or a folder now at its path, answers 410 deleted", async () => {
    const path = join(scratch, "d.png");
    writeFileSync(path, bytes("p", 1000));
    const file = fileOf(path, "image/png");
    rmSync(path);
    const deleted = await serveContentFile(file, new Request("x:"));
    expect([deleted.status, goneReason(deleted), await deleted.text()]).toEqual([410, "deleted", "File deleted."]);
    mkdirSync(path);
    expect(goneReason(await serveContentFile(file, new Request("x:")))).toBe("deleted");
  });

  it("a link put at the checked path is never followed (O_NOFOLLOW): 410 changed", async () => {
    const path = join(scratch, "l.png");
    writeFileSync(path, bytes("p", 1000));
    const file = fileOf(path, "image/png");
    const secret = join(scratch, "secret.png");
    writeFileSync(secret, "secret");
    rmSync(path);
    symlinkSync(secret, path);
    const response = await serveContentFile({ ...file, sig: statSig(secret) }, new Request("x:"));
    expect(response.status).toBe(410);
    expect(await response.text()).not.toContain("secret");
  });

  it("goneReason reads only an exact gone header", () => {
    const with_ = (value: string) => new Response(null, { headers: { "x-botling-content": value } });
    expect(goneReason(with_("gone; reason=deleted"))).toBe("deleted");
    expect(goneReason(with_("gone;reason=deleted"))).toBeNull();
    expect(goneReason(with_("gone; reason=deleted; x"))).toBeNull();
    expect(goneReason(new Response("bytes"))).toBeNull();
  });
});

// -------------------------------------------------------------------------------------------------
describe("chat media through the server's references (ContentProtocol + ContentService)", () => {
  const BOT = "bot-a";
  const STREAM = `bot:${BOT}` as StreamId;
  let store: ServerStore;
  let service: ContentService;
  let reqs = 0;
  const asked: string[] = [];
  const link: ContentLink = {
    content: (message) => { asked.push(message.t); return service.handle({ ...message, req: `r${++reqs}` } as never); },
    attachedServerId: () => store.meta("serverId")!,
  };

  async function open(options: Partial<ConstructorParameters<typeof ContentService>[0]> = {}) {
    store = await openServerStore(join(scratch, "data"));
    await store.submit((db) => ensureStream(db, STREAM));
    service = new ContentService({ store, dataDir: join(scratch, "data"), serverId: store.meta("serverId")!, ...options });
  }
  async function post(l: LineLike) {
    const message = { id: l.id, role: "bot", text: l.text, time: "2026-11-14T00:00:00.000Z", state: "done" };
    const { entries, ready } = await service.appendLine(STREAM, BOT, l, [{ kind: "message.added", body: { botId: BOT, message } }]);
    return { entry: entries[0]!, ready };
  }
  const chatRequest = (ref: string, line?: string, range?: string) => {
    const url = attachmentURL(BOT, ref, line);
    return { url: new URL(url), request: new Request(url, { headers: range ? { range } : {} }) };
  };
  afterEach(async () => { await service?.close(); await store?.close(); asked.length = 0; });

  it("a finished line's video, picture and PDF are served as they are now; other requests are left to 2.x", async () => {
    await open();
    const media = join(scratch, "media");
    mkdirSync(media);
    const video = join(media, "render one.mp4"), picture = join(media, "plot.png"), pdf = join(media, "report.pdf");
    const data = { video: bytes("v", 3 * MiB + 7), picture: bytes("p", 20_000), pdf: Buffer.concat([Buffer.from("%PDF-1.7\n"), bytes("d", 300_000)]) };
    writeFileSync(video, data.video); writeFileSync(picture, data.picture); writeFileSync(pdf, data.pdf);
    const { ready } = await post({ id: "m1", text: `![v](${pathToFileURL(video).href}) ![p](${picture}) [r](${pathToFileURL(pdf).href})` });
    const protocol = new ContentProtocol({ link: () => link, grants: new FileGrants() });

    // Right after the line's commit and after its content.ready: the same file.
    for (const phase of ["posted", "announced"]) {
      if (phase === "announced") await ready;
      const v = chatRequest(pathToFileURL(video).href, "m1", `bytes=${MiB}-${MiB + 99}`);
      const response = (await protocol.chatAttachment(v.url, v.request))!;
      expect(response.status, phase).toBe(206);
      expect(response.headers.get("content-range")).toBe(`bytes ${MiB}-${MiB + 99}/${data.video.length}`);
      expect(response.headers.get("content-security-policy")).toBe(CHAT_MEDIA_CSP);
      expect(Buffer.from(await response.arrayBuffer()).equals(data.video.subarray(MiB, MiB + 100))).toBe(true);
      // The renderer maps an absolute path to `file://<path>` (localMediaSource), unescaped.
      const p = chatRequest(`file://${picture}`, "m1");
      expect(Buffer.from(await (await protocol.chatAttachment(p.url, p.request))!.arrayBuffer()).equals(data.picture)).toBe(true);
      const d = chatRequest(pathToFileURL(pdf).href, "m1");
      const pdfResponse = (await protocol.chatAttachment(d.url, d.request))!;
      expect(pdfResponse.headers.get("content-type")).toBe("application/pdf");
      expect(Buffer.from(await pdfResponse.arrayBuffer()).equals(data.pdf)).toBe(true);
    }
    // The source rewritten: the line shows the new version (no copy is kept).
    const newer = bytes("newer", 1000);
    writeFileSync(video, newer);
    const again = chatRequest(pathToFileURL(video).href, "m1", "bytes=0-9");
    const rewritten = (await protocol.chatAttachment(again.url, again.request))!;
    expect(rewritten.headers.get("content-range")).toBe(`bytes 0-9/${newer.length}`);
    expect(Buffer.from(await rewritten.arrayBuffer()).equals(newer.subarray(0, 10))).toBe(true);
    // The probe of a file that is there: 404 (the page keeps its own "moved or deleted" handling).
    const probe = (ref: string, line?: string) => {
      const href = goneProbeURL(attachmentURL(BOT, ref, line))!;
      return protocol.chatAttachment(new URL(href), new Request(href));
    };
    expect((await probe(pathToFileURL(video).href, "m1"))!.status).toBe(404);
    // Deleted: 410 deleted, "File deleted."; its probe loads a picture (the page then shows 「檔案已刪除」).
    unlinkSync(video);
    const deleted = chatRequest(pathToFileURL(video).href, "m1");
    const gone = (await protocol.chatAttachment(deleted.url, deleted.request))!;
    expect([gone.status, gone.headers.get("x-botling-content"), await gone.text()]).toEqual([410, "gone; reason=deleted", "File deleted."]);
    const deletedProbe = (await probe(pathToFileURL(video).href, "m1"))!;
    expect([deletedProbe.status, deletedProbe.headers.get("content-type")]).toEqual([200, "image/gif"]);
    expect(Buffer.from(await deletedProbe.arrayBuffer()).subarray(0, 6).toString("latin1")).toBe("GIF89a");
    // A probe for a file the line did not name is the 2.x handler's (null), like the file itself.
    expect(await probe(pathToFileURL(join(media, "other.mp4")).href, "m1")).toBeNull();

    // Left to the 2.x handler (null): no line, another line, a file the line did not name, not a file URL, no server.
    for (const [ref, line] of [[pathToFileURL(video).href, undefined], [pathToFileURL(video).href, "m2"], [pathToFileURL(join(media, "other.mp4")).href, "m1"], ["pending-file-1", "m1"]] as const) {
      const r = chatRequest(ref, line);
      expect(await protocol.chatAttachment(r.url, r.request), `${ref} ${line}`).toBeNull();
    }
    const offline = new ContentProtocol({ link: () => null });
    const o = chatRequest(pathToFileURL(video).href, "m1");
    expect(await offline.chatAttachment(o.url, o.request)).toBeNull();
  });

  it("refuses a request whose entry does not reference the id (§9A.7)", async () => {
    await open();
    const a = join(scratch, "a.png"), b = join(scratch, "b.png");
    writeFileSync(a, bytes("a", 5000)); writeFileSync(b, bytes("b", 6000));
    const one = await post({ id: "m1", text: `![a](${a})` });
    const two = await post({ id: "m2", text: `![b](${b})` });
    await Promise.all([one.ready, two.ready]);
    const owner = store.meta("serverId")!;
    const found = await link.content({ t: "content.find", botId: BOT, line: "m1", url: `file://${a}` });
    expect(found.t === "content.found" && found.ref?.id.startsWith("sha256:")).toBe(true);
    const id = (found as MessageOf<"content.found">).ref!.id;
    const protocol = new ContentProtocol({ link: () => link, grants: new FileGrants() });
    const ask = (url: string) => protocol.handle(new Request(url));
    const good = await ask(contentUrl(owner, id, (found as MessageOf<"content.found">).ref!.entry));
    expect(good.status).toBe(200);
    expect(Buffer.from(await good.arrayBuffer()).equals(readFileSync(a))).toBe(true);
    // Line two's entry, an entry that does not exist, another stream: refused, no bytes.
    for (const entry of [two.entry, { stream: STREAM, seq: 999 }, { stream: "bot:other" as StreamId, seq: one.entry.seq }]) {
      const refused = await ask(contentUrl(owner, id, entry));
      expect(refused.status, JSON.stringify(entry)).toBe(404);
      expect(refused.headers.get("x-botling-content")).toBe("gone; reason=denied");
    }
    expect((await ask(contentUrl("another-server", id, one.entry))).status).toBe(503);
    expect((await ask(contentUrl(owner, id, one.entry, "poster"))).status).toBe(410);
    expect((await ask(`${CONTENT_SCHEME}://c/${owner}/${id}/original`)).status).toBe(404); // no proof
    // The browser pane's session never serves references (web pages share it).
    expect((await protocol.handle(new Request(contentUrl(owner, id, one.entry)), "pane")).status).toBe(404);
  });

  it("a file rewritten between the server's check and main's open is asked for once more, and served as it is now", async () => {
    await open();
    const v = join(scratch, "race.mp4");
    writeFileSync(v, bytes("first", 50_000));
    const { ready } = await post({ id: "m1", text: `![v](${pathToFileURL(v).href})` });
    await ready;
    const newer = bytes("second", 70_000);
    let opens = 0;
    const racing: ContentLink = {
      attachedServerId: link.attachedServerId,
      content: async (message) => {
        const answer = await link.content(message);
        // The first open's file is rewritten just after the server checked it.
        if (message.t === "content.open" && ++opens === 1) writeFileSync(v, newer);
        return answer;
      },
    };
    const protocol = new ContentProtocol({ link: () => racing, grants: new FileGrants() });
    const r = chatRequest(pathToFileURL(v).href, "m1");
    const response = (await protocol.chatAttachment(r.url, r.request))!;
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(newer)).toBe(true);
    expect(asked).toEqual(["content.find", "content.open", "content.open"]);
  });
});

// -------------------------------------------------------------------------------------------------
describe("installContentProtocol wraps the 2.x main's protocol calls", () => {
  it("adds the scheme, answers indexed chat media first and serves only granted PDFs on the pane session", async () => {
    const registered: CustomSchemeLike[][] = [];
    const handlers = new Map<string, (request: Request) => Response | Promise<Response>>();
    const paneHandlers = new Map<string, (request: Request) => Response | Promise<Response>>();
    const protocol: ProtocolLike = { registerSchemesAsPrivileged: (schemes) => { registered.push(schemes); }, handle: (scheme, handler) => { handlers.set(scheme, handler); } };
    let ready!: () => void;
    const whenReady = new Promise<void>((resolve) => { ready = resolve; });
    const grants = new FileGrants();
    const served: string[] = [];
    const content = new ContentProtocol({ link: () => null, grants });
    content.chatAttachment = async (url) => { served.push(url.pathname); return url.searchParams.get("line") === "m1" ? new Response("from the server") : null; };
    installContentProtocol({ protocol, whenReady: () => whenReady, paneProtocol: () => ({ handle: (scheme, handler) => { paneHandlers.set(scheme, handler); } }), content });

    // What 2.x main does at load.
    protocol.registerSchemesAsPrivileged([{ scheme: "botling-chat", privileges: { standard: true } }]);
    protocol.handle("botling-chat", () => new Response("from 2.x"));
    protocol.handle("botling-preview", () => new Response("preview"));
    expect(registered).toEqual([[{ scheme: "botling-chat", privileges: { standard: true } }, { scheme: CONTENT_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]]);
    const chat = handlers.get("botling-chat")!;
    expect(await (await chat(new Request("botling-chat://chat/attachment/bot-a/x?line=m1"))).text()).toBe("from the server");
    expect(await (await chat(new Request("botling-chat://chat/attachment/bot-a/x"))).text()).toBe("from 2.x");
    expect(await (await chat(new Request("botling-chat://chat/index.html"))).text()).toBe("from 2.x");
    expect(await (await handlers.get("botling-preview")!(new Request("botling-preview://x"))).text()).toBe("preview");
    expect(handlers.has(CONTENT_SCHEME)).toBe(false);

    ready();
    await whenReady;
    await Promise.resolve();
    expect(handlers.has(CONTENT_SCHEME)).toBe(true);
    const pane = paneHandlers.get(CONTENT_SCHEME)!;
    const pdf = join(scratch, "paper.pdf");
    const data = Buffer.concat([Buffer.from("%PDF-1.4\n"), bytes("pdf", 50_000)]);
    writeFileSync(pdf, data);
    const url = grants.grant(pdf);
    expect(url).toMatch(/^botling-content:\/\/file\/[0-9a-f]{32}\/paper\.pdf$/);
    expect(grants.grant(pdf)).toBe(url);
    const response = await pane(new Request(url, { headers: { range: "bytes=0-8" } }));
    expect(response.status).toBe(206);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-security-policy")).toBeNull();
    expect(await response.text()).toBe("%PDF-1.4\n");
    expect((await pane(new Request(`botling-content://file/${"0".repeat(32)}/paper.pdf`))).status).toBe(404);
    expect((await pane(new Request("botling-content://c/o/sha256:x/original?e=bot:a.1"))).status).toBe(404);
  });
});

// -------------------------------------------------------------------------------------------------
describe("the v3 path loads no `file:` URL for chat media or PDFs", () => {
  it("the Botling 3 main bundle imports browser-pdf-v3.ts directly without esbuild alias shims", async () => {
    const v3 = (await build({
      absWorkingDir: root, preserveSymlinks: true, bundle: true, platform: "node", format: "cjs", target: "node22",
      entryPoints: [join(root, "src/main-v3/main.ts")], outfile: join(root, "out/unused.cjs"), write: false, metafile: true, external: ["electron", "original-fs"], logLevel: "silent",
    })).metafile!;
    for (const importer of ["src/main/browser-host.ts", "src/main/commands/links.ts", "src/main/report-preview.ts"]) {
      const pdfImports = v3.inputs[importer]!.imports.filter((item) => item.path.includes("browser-pdf") || (item.original ?? "").includes("browser-pdf"));
      expect(pdfImports.map((item) => item.path), importer).toEqual(["src/main-v3/browser-pdf-v3.ts"]);
    }
    expect(Object.keys(v3.inputs)).toContain("src/main-v3/content-install.ts");
  }, 60_000);

  it("a v3 PDF tab loads a content URL; dropped and linked PDFs keep the 2.x rules", () => {
    const path = join(scratch, "x.pdf");
    const url = pdfV3.pdfFileUrl(path);
    expect(url.startsWith(`${CONTENT_SCHEME}://file/`)).toBe(true);
    expect(pdfV3.localPdfPath(url)).toBe(path);
    expect(pdfV3.fileLabel(url)).toBe("x.pdf");
    // A file dropped onto a PDF tab (now a content page) opens nothing; onto a web page it opens as in 2.x.
    expect(pdfV3.fileNavigation(pathToFileURL(path).href, url, false)).toBe("refuse");
    expect(pdfV3.fileNavigation(pathToFileURL(path).href, "https://example.com/", false)).toBe("open");
  });

  it("chat media maps to the chat origin, never to `file:`", () => {
    const next = seeded(7);
    const names = ["a.png", "clip one.mp4", "r%20x.pdf", "ü.webm", "#hash.png", "q?.mp4"];
    for (let i = 0; i < 200; i++) {
      const name = names[Math.floor(next() * names.length)]!;
      const dir = `/work/${Math.floor(next() * 1e6)}`;
      const raw = next() < 0.5 ? `${dir}/${name}` : pathToFileURL(`${dir}/${name}`).href;
      const mapped = localMediaSource("bot-a", raw, next() < 0.5 ? `m${i}` : undefined);
      expect(mapped.startsWith("botling-chat://chat/attachment/bot-a/"), raw).toBe(true);
    }
  });
});
