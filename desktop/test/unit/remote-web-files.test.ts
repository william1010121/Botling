// @vitest-environment jsdom
// The Remote v1 page's linked files (web-remote/src/files.ts, app.ts, back.ts) over a scripted host, jsdom only (no
// window): a chip or picture at the link's place (an older agent: the link stays its name), pieces asked one at a time
// and from where the last ended, the preview closed by back without leaving the chat, nothing held or asked after it
// closes, and "needs a connection" while offline.
import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteApp, type AppDeps, type RemoteChat } from "../../web-remote/src/app";
import type { CallResult, HostConnection, HostConnectionOptions, Pairing } from "../../web-remote/src/client";
import { MemoryKeyValue, PageStore } from "../../web-remote/src/store";
import { linkHash } from "../../src/remote/file-links";
import { until } from "../helpers";

const pairing: Pairing = { hostId: "H1", hostName: "Studio", room: "r".repeat(43), token: "t".repeat(43), deviceId: "d1", expiresAt: 0 };
const PDF = "file:///w/report.pdf", PNG = "file:///w/chart.png";
const chat: RemoteChat = {
  botId: "B1", more: false, running: null,
  lines: [{ id: "a1", role: "bot", text: `Here: [the report](${PDF}), [notes](file:///w/notes.txt)\n\n![chart](${PNG})`, time: "", state: "done", cut: false }],
};

interface Asked { link: string; offset: number; length: number; version?: string; answer: (result: CallResult) => void }

function mount(options: { files?: boolean; nav?: AppDeps["nav"] } = {}) {
  const root = document.createElement("div");
  document.body.append(root);
  const asked: Asked[] = [];
  const host = { connState: "live", files: options.files ?? true, features: 2, watch: () => undefined, start: () => undefined, stop: () => undefined, resume: () => undefined } as Record<string, unknown>;
  let connection!: HostConnectionOptions;
  host.start = () => connection.onState?.("live");
  host.call = (op: string, args: Record<string, unknown>) => new Promise<CallResult>((resolve) => {
    if (op === "bots.list") resolve({ ok: true, result: { bots: [{ id: "B1", name: "alpha", role: "bot", avatar: "", parent: null, phase: "awake", working: false, unread: 0, approvals: 0, problem: null, job: null, doing: null, workers: [] }], waiting: [] } });
    else if (op === "chat.read") resolve({ ok: true, result: chat });
    else if (op === "file.read") asked.push({ ...(args as unknown as Omit<Asked, "answer">), answer: resolve });
  });
  const opened: unknown[] = [];
  const store = new PageStore(new MemoryKeyValue());
  store.savePairing(pairing);
  const app = new RemoteApp(root, {
    store, url: "ws://relay.test/ws", pair: async () => pairing, takeFragment: () => "", listGapMs: 0, readGapMs: 0, viewport: null, visible: () => true,
    ...(options.nav ? { nav: options.nav } : {}),
    loadPdf: async () => ({ openPdf: async (content: HTMLElement, data: ArrayBuffer) => { opened.push(data.byteLength); content.append("pages"); return { redraw: () => undefined, destroy: () => { opened.push("destroyed"); } }; } }),
    connect: (_pairing, given) => { connection = given; return host as unknown as HostConnection; },
  });
  const $ = <T extends Element = HTMLElement>(selector: string) => root.querySelector<T>(selector);
  const offline = () => { host.connState = "offline"; connection.onState?.("offline"); };
  return { app, root, asked, host, opened, $, offline };
}

const bytes = (n: number) => btoa("x".repeat(n));
const give = (ask: Asked, size: number, over: Record<string, unknown> = {}) => {
  const image = ask.link === linkHash(PNG);
  ask.answer({ ok: true, result: { name: image ? "chart.png" : "report.pdf", kind: image ? "image" : "pdf", type: image ? "image/png" : "application/pdf", size, version: "v".repeat(16), offset: ask.offset, data: bytes(Math.min(ask.length, size - ask.offset)), ...over } });
};
const next = async (asked: Asked[], n: number) => { await until(() => asked.length > n, { what: `request ${n + 1}` }); return asked[n]!; };

// jsdom's Blob has no arrayBuffer(); every browser the page targets has it.
Blob.prototype.arrayBuffer ??= function (this: Blob) {
  return new Promise<ArrayBuffer>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.readAsArrayBuffer(this); });
};
afterEach(() => { document.body.replaceChildren(); localStorage.clear(); vi.unstubAllGlobals(); });

describe("remote v1 page: linked files", () => {
  it("shows a chip and a picture at the links' places, asking one thing at a time", async () => {
    const { app, asked, $, root } = mount();
    app.openChat("B1");
    const first = await next(asked, 0);
    expect(asked).toHaveLength(1);
    // What the chip says about itself comes before the picture's bytes.
    expect(first).toMatchObject({ link: linkHash(PDF), offset: 0, length: 0 });
    expect(root.querySelector(".line.role-bot")!.textContent).toContain("notes");
    expect(root.querySelectorAll(".file-chip")).toHaveLength(2);
    give(first, 40_000);
    await until(() => $(".file-chip .file-meta")!.textContent === "40 KB");
    expect($(".file-chip .file-name")!.textContent).toBe("the report");
    const picture = await next(asked, 1);
    expect(picture).toMatchObject({ link: linkHash(PNG), offset: 0 });
    give(picture, 100);
    await until(() => $(".file-shot img"));
    expect($<HTMLImageElement>(".file-shot img")!.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(asked).toHaveLength(2);
  });

  it("leaves the links as their names for an older agent, asking nothing", async () => {
    const { app, asked, root } = mount({ files: false });
    app.openChat("B1");
    await until(() => root.querySelector(".line.role-bot"));
    expect(root.querySelector(".file-chip")).toBeNull();
    expect(root.querySelector(".line.role-bot")!.textContent).toContain("the report");
    expect(asked).toHaveLength(0);
  });

  it("reads a preview piece by piece, goes on after a lost answer, and back closes only it and holds nothing", async () => {
    let pop = () => undefined as void, depth = 0;
    const { app, asked, $, opened } = mount({ nav: { push: () => { depth++; }, back: () => { depth--; queueMicrotask(() => pop()); }, onPop: (run) => { pop = run; } } });
    app.openChat("B1");
    give(await next(asked, 0), 40_000);
    give(await next(asked, 1), 100);
    $(".file-chip")!.click();
    expect(depth).toBe(2);
    expect($(".viewer")!.hidden).toBe(false);
    const piece = await next(asked, 2);
    expect(piece).toMatchObject({ link: linkHash(PDF), offset: 0, length: 16_384 });
    expect(piece.version).toBeUndefined();
    give(piece, 40_000);
    const second = await next(asked, 3);
    expect(second).toMatchObject({ offset: 16_384, version: "v".repeat(16) });
    second.answer({ ok: false, error: { code: "offline", message: "" } });
    const again = await next(asked, 4);
    expect(again).toMatchObject({ offset: 16_384, version: "v".repeat(16) });
    give(again, 40_000);
    await until(() => opened.length === 1);
    expect(opened).toEqual([40_000]);
    expect($<HTMLButtonElement>(".viewer-save")!.disabled).toBe(false);
    // The system's back.
    depth--;
    pop();
    expect($(".viewer")!.hidden).toBe(true);
    expect($(".composer-input")).not.toBeNull();
    expect(app.botId).toBe("B1");
    expect(opened).toEqual([40_000, "destroyed"]);
    // Nothing was kept: opened again, it is read from the start.
    $(".file-chip")!.click();
    const anew = await next(asked, 5);
    expect(anew.offset).toBe(0);
    // Closed with a piece out: its answer is dropped and no more is asked.
    $(".viewer-close")!.click();
    give(anew, 40_000);
    await expect(until(() => asked.length > 6, { timeout: 400 })).rejects.toThrow();
  });

  it("says why a file cannot be read, and starts over after it changed", async () => {
    const { app, asked, $ } = mount();
    app.openChat("B1");
    give(await next(asked, 0), 40_000);
    give(await next(asked, 1), 100);
    $(".file-chip")!.click();
    give(await next(asked, 2), 40_000);
    (await next(asked, 3)).answer({ ok: false, error: { code: "changed", message: "" } });
    await until(() => $(".viewer-retry"));
    expect($(".viewer-status")!.textContent).toContain("changed");
    $(".viewer-retry")!.click();
    const anew = await next(asked, 4);
    expect(anew).toMatchObject({ offset: 0 });
    expect(anew.version).toBeUndefined();
  });

  it("says a chip needs a connection while offline", async () => {
    const { app, asked, $, offline } = mount();
    app.openChat("B1");
    give(await next(asked, 0), 40_000);
    offline();
    await until(() => $(".file-chip .file-meta")!.textContent === "Needs a connection");
  });
});
