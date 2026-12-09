// Core v5 `html_render` attachments in the v3 window (src/main-v3/v5-adapter/html-renders.ts): refs on Core v5's rows become
// `displays` of the adapter's own card, the documents are read only for the project whose rows name them and only when
// they keep an offline policy at the top of their head, a reload (snapshot, history) brings every card back, and the card
// puts the document in an `allow-scripts`-only frame whose height and look it alone controls. A fake Core v5 and a
// hand-driven clock; every envelope that leaves is checked with the renderer's own schemas. Nothing opens a window.
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { EventEnvelope, MessageView, PROTOCOL_VERSION, ResponseEnvelope, type Command, type ComponentInfoView, type Event } from "../../src/contract";
import type { PilotHtmlRender, PilotInput, PilotMessage, PilotProject, PilotResult, PilotSnapshot } from "../../src/contract/pilot";
import type { Clock } from "../../src/fe-link/link-types";
import { V5CoreClient } from "../../src/main-v3/v5-adapter/client";
import {
  HTML_DOCUMENT_LIMIT, HTML_MAX_HEIGHT, HTML_RENDER_COMPONENT, HTML_RENDER_INFO, HtmlRenderStore, htmlRenderPath, offlineDocument, offlinePolicy,
} from "../../src/main-v3/v5-adapter/html-renders";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import { BotTrack } from "../../src/main-v3/v5-adapter/sync";
import { botView } from "../../src/main-v3/v5-adapter/views";
import { COMPONENT_CSP } from "../../src/main/card-page";
import { chatState } from "../../src/renderer/payload";

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: {
    runScripts: "dangerously";
    virtualConsole: object;
    beforeParse(window: Window): void;
  }) => { window: Window & typeof globalThis };
  VirtualConsole: new () => object;
};

// What core-v5 visuals/document.ts `renderDocument` writes (its `renderCsp` and trusted head), byte for byte up to the body.
const CORE_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:";
const coreHead = (policy = CORE_CSP, html = "<html>") => `<!doctype html>${html}<head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<style>:root{color-scheme:light dark}body{margin:0;display:flow-root;font:14px system-ui,sans-serif}
svg,img,canvas{max-width:100%}</style>
`;
const coreDocument = (body: string, policy?: string, html?: string) => `${coreHead(policy, html)}</head><body>${body}</body></html>`;

const hex = (char: string) => char.repeat(64);
const REF_A: PilotHtmlRender = { id: hex("a"), title: "Throughput <chart>" };
const REF_B: PilotHtmlRender = { id: hex("b"), title: "Latency" };
const DOC_A = coreDocument("<svg><text>A</text></svg>");
const DOC_B = coreDocument("<p>B</p>");

const decoded = (data: string): { title: string; html?: string } => {
  const parsed = JSON.parse(data) as { title: string; html?: string };
  return parsed.html === undefined ? parsed : { ...parsed, html: Buffer.from(parsed.html, "base64").toString("utf8") };
};
const cards = (message: MessageView | undefined) => (message?.displays ?? []).map((display) => {
  expect(display.name).toBe(HTML_RENDER_COMPONENT);
  expect(display.command).toBeNull();
  return decoded(display.data);
});

describe("which documents the card may show", () => {
  it("accepts Core v5's document and its offline policy", () => {
    expect(offlinePolicy(CORE_CSP)).toBe(true);
    expect(offlineDocument(Buffer.from(DOC_A))).toBe(DOC_A);
    expect(offlineDocument(Buffer.from(coreDocument("<p>x</p>", CORE_CSP, '<html lang="zh-Hant">')))).not.toBeNull();
  });

  it("refuses a policy that lets the document reach anything outside itself", () => {
    for (const policy of [
      "", "script-src 'unsafe-inline'", "default-src 'self'", "default-src *", "default-src 'none' https:",
      CORE_CSP.replace("img-src data:", "img-src data: https://example.invalid"),
      CORE_CSP.replace("img-src data:", "img-src *"), CORE_CSP + "; connect-src https:", CORE_CSP + "; script-src 'unsafe-eval'",
      CORE_CSP + "; font-src blob:", CORE_CSP + "; frame-src botling-card:", CORE_CSP + "; img-src 'self'",
      CORE_CSP.replace("script-src 'unsafe-inline'", "script-src 'unsafe-inline' 'nonce-abc'"), CORE_CSP + "; default-src 'none'",
      CORE_CSP + "; media-src",
    ]) expect(offlinePolicy(policy), policy).toBe(false);
  });

  it("allows only known directives, CSP3's -elem/-attr forms held to the same sources, and no entity or second policy (CS-03)", () => {
    for (const policy of [
      CORE_CSP + "; script-src-elem https://example.invalid", CORE_CSP + "; style-src-elem https:", CORE_CSP + "; script-src-attr *",
      CORE_CSP + "; style-src-attr 'self'", CORE_CSP.replace("base-uri 'none'", "base-uri https:"),
      CORE_CSP.replace("form-action 'none'", "form-action https://example.invalid"), CORE_CSP.replace("default-src 'none'", "default-src 'none' data:"),
      CORE_CSP + "; report-uri https://example.invalid", CORE_CSP + "; report-to x", CORE_CSP + "; sandbox allow-same-origin",
      CORE_CSP + "; upgrade-insecure-requests", CORE_CSP + "; navigate-to https:",
      // An entity in the attribute is decoded by the browser (`&#x3b;` is ";"), and a comma starts a second policy.
      CORE_CSP.replace("img-src data:", "img-src data:&#x3b; connect-src https://example.invalid"), CORE_CSP + "&#59", CORE_CSP + "&amp;",
      CORE_CSP + ", connect-src https:",
    ]) expect(offlinePolicy(policy), policy).toBe(false);
    for (const policy of [
      CORE_CSP + "; script-src-elem 'unsafe-inline'", CORE_CSP + "; style-src-attr 'unsafe-inline'", CORE_CSP + "; connect-src 'none'",
      CORE_CSP + "; frame-src 'none'; worker-src 'none'",
    ]) expect(offlinePolicy(policy), policy).toBe(true);
  });

  it("refuses a document whose head does not open with that policy, that is not UTF-8, or that is over Core v5's cap", () => {
    const refused = [
      "", "<svg></svg>",
      // Author markup that would run before the policy.
      coreDocument("<p>x</p>").replace("<meta charset=\"utf-8\">", "<script>fetch('https://example.invalid')</script><meta charset=\"utf-8\">"),
      coreDocument("<p>x</p>").replace('<meta name="viewport"', '<link rel="prefetch" href="https://example.invalid"><meta name="viewport"'),
      // The policy only in the body.
      `<!doctype html><html><head></head><body><meta http-equiv="Content-Security-Policy" content="${CORE_CSP}"></body></html>`,
      coreDocument("<p>x</p>", CORE_CSP.replace("img-src data:", "img-src https:")),
      // Only Core v5's charset and viewport <meta> may come before the policy: no refresh, no other http-equiv (CS-03).
      coreDocument("<p>x</p>").replace('<meta name="viewport"', '<meta http-equiv="refresh" content="0;url=https://example.invalid">\n<meta name="viewport"'),
      coreDocument("<p>x</p>").replace("<meta charset=\"utf-8\">", '<meta http-equiv="refresh" content="0;url=https://example.invalid">'),
      coreDocument("<p>x</p>").replace('<meta name="viewport"', '<meta name="referrer" content="unsafe-url">\n<meta name="viewport"'),
      coreDocument("<p>x</p>").replace('content="width=device-width,initial-scale=1"', 'content="x" http-equiv="refresh"'),
      // An attribute with ">" in <html> makes the head unreadable: refused, never guessed.
      coreDocument("<p>x</p>", CORE_CSP, '<html data-x=">">'),
    ];
    for (const text of refused) expect(offlineDocument(Buffer.from(text)), text.slice(0, 120)).toBeNull();
    expect(offlineDocument(Buffer.concat([Buffer.from(coreHead()), Buffer.from([0xff, 0xfe]), Buffer.from("</head></html>")]))).toBeNull();
  });

  it("forms a request path only from a project id and a 64-hex render id (L-006, CS-01)", () => {
    expect(htmlRenderPath("p1", REF_A.id)).toBe(`/api/bots/p1/html-renders/${REF_A.id}`);
    for (const [project, id] of [
      ["p1", "constructor"], ["p1", "__proto__"], ["p1", "../" + hex("a").slice(3)], ["p1", hex("A")], ["p1", hex("a").slice(1)],
      ["p1", hex("a") + "a"], ["p1", `${hex("a").slice(1)}/`], ["..", REF_A.id], ["a/b", REF_A.id], ["", REF_A.id], ["x".repeat(65), REF_A.id],
      ["p1", `${hex("a").slice(3)}%2e`],
    ]) expect(htmlRenderPath(project!, id!), `${project} ${id}`).toBeNull();
  });
});

describe("HtmlRenderStore", () => {
  const reader = (docs: Record<string, string | number>) => {
    const reads: string[] = [];
    const read = async (projectId: string, id: string) => {
      reads.push(`${projectId}/${id}`);
      const doc = Object.hasOwn(docs, `${projectId}/${id}`) ? docs[`${projectId}/${id}`] : 404;
      return typeof doc === "string" ? { ok: true as const, bytes: Buffer.from(doc) } : { ok: false as const, status: doc! };
    };
    return { reads, read };
  };

  it("reads each project's render once, and never shows one project's document for another project's ref", async () => {
    const { reads, read } = reader({ [`p2/${REF_A.id}`]: DOC_A });
    const store = new HtmlRenderStore(read);
    await store.load("p2", [REF_A]);
    await store.load("p2", [REF_A]);
    expect(cards({ id: "1", role: "bot", text: "", time: "t", displays: store.displays("p2", [REF_A]) })).toEqual([{ title: REF_A.title, html: DOC_A }]);
    // p1's row names the same id: it is read with p1's own path (Core v5 answers 404 there) and shows no document.
    await store.load("p1", [REF_A]);
    await store.load("p1", [REF_A]);
    expect(reads).toEqual([`p2/${REF_A.id}`, `p1/${REF_A.id}`]);
    expect(cards({ id: "1", role: "bot", text: "", time: "t", displays: store.displays("p1", [REF_A]) })).toEqual([{ title: REF_A.title }]);
  });

  it("asks nothing for an id or project that cannot form a path, and still shows the card's title", async () => {
    const { reads, read } = reader({});
    const store = new HtmlRenderStore(read);
    const bad = [{ id: "constructor", title: "C" }, { id: "__proto__", title: "P" }, { id: "../x", title: "D" }];
    await store.load("p1", bad);
    await store.load("..", [REF_A]);
    expect(reads).toEqual([]);
    expect(store.displays("p1", bad).map((display) => decoded(display.data))).toEqual([{ title: "C" }, { title: "P" }, { title: "D" }]);
  });

  it("refuses a document that is not offline and does not ask for it again; a 503 is asked for again", async () => {
    const audits: string[] = [];
    const docs: Record<string, string | number> = { [`p1/${REF_A.id}`]: "<script>fetch('https://example.invalid')</script>", [`p1/${REF_B.id}`]: 503 };
    const { reads, read } = reader(docs);
    const store = new HtmlRenderStore(read, (entry) => audits.push(entry));
    await store.load("p1", [REF_A, REF_B]);
    await store.load("p1", [REF_A, REF_B]);
    expect(reads.filter((key) => key.endsWith(REF_A.id))).toHaveLength(1);
    expect(reads.filter((key) => key.endsWith(REF_B.id))).toHaveLength(2);
    expect(store.displays("p1", [REF_A, REF_B]).map((display) => decoded(display.data))).toEqual([{ title: REF_A.title }, { title: REF_B.title }]);
    expect(audits).toEqual([expect.stringContaining("refused: not an offline document")]);
    docs[`p1/${REF_B.id}`] = DOC_B;
    await store.load("p1", [REF_B]);
    expect(decoded(store.displays("p1", [REF_B])[0]!.data)).toEqual({ title: REF_B.title, html: DOC_B });
  });

  it("drops a read that settles after a machine switch (CS-02)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const store = new HtmlRenderStore(async () => { await gate; return { ok: true, bytes: Buffer.from(DOC_A) }; });
    const loading = store.load("p1", [REF_A]);
    store.clear();
    release();
    await loading;
    expect(decoded(store.displays("p1", [REF_A])[0]!.data)).toEqual({ title: REF_A.title });
  });

  it("keeps at most its budget, the least recently used going first", async () => {
    const docs = { [`p1/${REF_A.id}`]: DOC_A, [`p1/${REF_B.id}`]: DOC_B };
    const { read } = reader(docs);
    const size = Buffer.from(DOC_A).toString("base64").length + Buffer.from(DOC_B).toString("base64").length - 1;
    const store = new HtmlRenderStore(read, () => undefined, size);
    await store.load("p1", [REF_A]);
    await store.load("p1", [REF_B]);
    expect(store.displays("p1", [REF_A, REF_B]).map((display) => decoded(display.data).html)).toEqual([undefined, DOC_B]);
  });

  it("carries the largest document Core v5 serves inside one card's data, and refuses one byte more (CS-10)", async () => {
    const head = coreHead();
    const tail = "</p></body></html>";
    // CJK (3 bytes each) and escaped characters fill the body to exactly Core v5's cap.
    const room = HTML_DOCUMENT_LIMIT - Buffer.byteLength(head + "</head><body><p>" + tail);
    const cjk = "圖\"\\\n".repeat(Math.floor(room / 6));
    const pad = "x".repeat(room - Buffer.byteLength(cjk));
    const largest = `${head}</head><body><p>${cjk}${pad}${tail}`;
    expect(Buffer.byteLength(largest)).toBe(HTML_DOCUMENT_LIMIT);
    const { read } = reader({ [`p1/${REF_A.id}`]: largest, [`p1/${REF_B.id}`]: largest + " " });
    const store = new HtmlRenderStore(read);
    const refs = Array.from({ length: 8 }, () => REF_A);
    await store.load("p1", [...refs, REF_B]);
    const displays = store.displays("p1", refs);
    expect(displays).toHaveLength(8);
    const line = { id: "1", role: "bot" as const, text: "", time: "2026-12-07T00:00:00.000Z", displays };
    expect(MessageView.safeParse(line).success).toBe(true);
    expect(EventEnvelope.safeParse({ v: PROTOCOL_VERSION, epoch: "e", seq: 1, event: { type: "message.added", botId: "p1", message: line } }).success).toBe(true);
    expect(decoded(displays[0]!.data).html).toBe(largest);
    expect(decoded(store.displays("p1", [REF_B])[0]!.data)).toEqual({ title: REF_B.title });
  });
});

// ------------------------------------------------------------------------------------------------
// The client: snapshot, live turn, history, a new window.

class FakeClock implements Clock {
  time = 1_000_000;
  private timers: { at: number; run: () => void; id: number }[] = [];
  private next = 0;
  now(): number { return this.time; }
  setTimeout(run: () => void, ms: number): unknown {
    const id = ++this.next;
    this.timers.push({ at: this.time + ms, run, id });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers = this.timers.filter((timer) => timer.id !== handle); }
  advance(ms: number): void {
    this.time += ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= this.time).sort((a, b) => a.at - b.at)[0];
      if (!due) return;
      this.timers = this.timers.filter((timer) => timer !== due);
      due.run();
    }
  }
}

/** Lets every queued promise and I/O callback run (no wall-clock wait). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((done) => setImmediate(done));
}

const MAIN: PilotProject = { id: "main", name: "Main", role: "main" };
const P1: PilotProject = { id: "p1", name: "Alpha", role: "project", cwd: "/work/alpha", permissionMode: "ask" };
const P2: PilotProject = { id: "p2", name: "Beta", role: "project", cwd: "/work/beta", permissionMode: "ask" };

function snapshotOf(project: PilotProject, rest: Partial<PilotSnapshot> = {}): PilotSnapshot {
  return {
    project, messages: [], nextBefore: null, workers: [], approvals: [],
    coordinator: { halted: false, recent: [] }, halted: false, permissions: { reply: true, approve: true }, ...rest,
  };
}

function rig(docs: Map<string, string>, snapshots: Map<string, PilotSnapshot>) {
  const clock = new FakeClock();
  const envelopes: EventEnvelope[] = [];
  const reads: string[] = [];
  let emit: (event: { type: string; projectIds?: string[] }) => void = () => undefined;
  const answers: Partial<Record<PilotInput["type"], (input: PilotInput) => PilotResult | undefined>> = {};
  /** History pages (`snapshot` with `before`) and document reads wait for these before they answer. */
  const hold: { history: Promise<void> | null; html: Promise<void> | null } = { history: null, html: null };
  const client = new V5CoreClient({
    onEvent: (envelope) => envelopes.push(envelope),
    audit: () => undefined,
    connection: (send) => {
      emit = send as typeof emit;
      return {
        connect: () => undefined,
        post: async (input) => {
          if (input.type === "snapshot" && input.before !== undefined && hold.history) await hold.history;
          const custom = answers[input.type]?.(input);
          if (custom) return custom;
          if (input.type === "bots") return { ok: true, value: [...snapshots.values()].map((snapshot) => snapshot.project) };
          if (input.type === "snapshot") {
            const snapshot = snapshots.get(input.id);
            return snapshot ? { ok: true, value: snapshot } : { ok: false, status: 404 };
          }
          return { ok: true, value: null };
        },
        upload: async () => ({ ok: false, status: 503 }),
        download: async () => ({ ok: false, status: 404 }),
        html: async (projectId, renderId) => {
          reads.push(`${projectId}/${renderId}`);
          if (hold.html) await hold.html;
          const doc = docs.get(`${projectId}/${renderId}`);
          return doc === undefined ? { ok: false, status: 404 } : { ok: true, bytes: Buffer.from(doc) };
        },
        close: async () => undefined,
      };
    },
    store: new LocalStore(null, "en"),
    clock,
    newEpoch: () => "epoch-1",
  });
  const ask = async (cmd: Command) => {
    const response = await client.request(cmd);
    expect(ResponseEnvelope.safeParse(response).success).toBe(true);
    if (!response.ok) throw new Error(response.error.message);
    return response.result;
  };
  const start = async () => {
    client.start();
    emit({ type: "ready" });
    await settle();
  };
  const changed = async (...projectIds: string[]) => {
    emit({ type: "changed", projectIds });
    clock.advance(50);
    await settle();
  };
  const events = () => envelopes.map((envelope) => {
    expect(EventEnvelope.safeParse(envelope).success).toBe(true);
    return envelope.event;
  });
  return { client, reads, answers, hold, ask, start, changed, events };
}

const chatOf = (result: unknown) => result as { chat: { messages: MessageView[] } | null; components: Record<string, ComponentInfoView> };
const updates = (events: Event[], id: string) => events.flatMap((event) => (event.type === "message.updated" || event.type === "message.added") && event.message.id === id ? [event.message] : []);

describe("V5CoreClient html_render cards", () => {
  it("shows every card on its line in the first snapshot, offers the card in the component list, and keeps it out of the / menu", async () => {
    const docs = new Map([[`p1/${REF_A.id}`, DOC_A], [`p1/${REF_B.id}`, DOC_B]]);
    const messages: PilotMessage[] = [
      { id: 1, role: "user", text: "plot it" },
      { id: 2, role: "coordinator", text: "Here", htmlRenders: [REF_A, REF_B] },
    ];
    const t = rig(docs, new Map([["main", snapshotOf(MAIN)], ["p1", snapshotOf(P1, { messages })]]));
    await t.start();
    const result = chatOf(await t.ask({ type: "chat.snapshot", botId: "p1" }));
    const [user, reply] = result.chat!.messages;
    expect(user!.displays).toBeUndefined();
    expect(cards(reply)).toEqual([{ title: REF_A.title, html: DOC_A }, { title: REF_B.title, html: DOC_B }]);
    expect(result.components[HTML_RENDER_COMPONENT]).toEqual(HTML_RENDER_INFO);
    const bot = botView(P1, { working: false, approvals: 0, subagents: 0, unread: 0, lastActivity: null, heads: ["claude"] });
    const { state } = chatState(bot, { botId: "p1", messages: result.chat!.messages, running: null, live: [], runs: [] }, new Date(0), null, { components: result.components });
    expect(Object.keys(state.components)).toEqual([HTML_RENDER_COMPONENT]);
    expect(state.slashComponents).toEqual([]);
    expect(state.slashLibrary).toEqual([]);
    expect(t.reads.sort()).toEqual([`p1/${REF_A.id}`, `p1/${REF_B.id}`]);
    await t.client.stop();
  });

  it("follows a turn: the card shows on the user line while it runs, then moves to the reply that lands (no flicker of the reply id)", async () => {
    const docs = new Map([[`p1/${REF_A.id}`, DOC_A]]);
    const snapshots = new Map([["main", snapshotOf(MAIN)], ["p1", snapshotOf(P1)]]);
    const t = rig(docs, snapshots);
    await t.start();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    await t.ask({ type: "chat.shown", botId: "p1", view: "chat", tab: null });
    snapshots.set("p1", snapshotOf(P1, {
      messages: [{ id: 5, role: "user", text: "plot", htmlRenders: [REF_A] }],
      coordinator: { halted: false, live: { messageId: 5, text: "Drawing", cancelling: false }, recent: [{ messageId: 5, status: "running" }] },
    }));
    await t.changed("p1");
    expect(updates(t.events(), "5").map(cards)).toEqual([[{ title: REF_A.title, html: DOC_A }]]);
    snapshots.set("p1", snapshotOf(P1, {
      messages: [{ id: 5, role: "user", text: "plot" }, { id: 6, role: "coordinator", text: "Done", htmlRenders: [REF_A] }],
      coordinator: { halted: false, recent: [{ messageId: 5, status: "completed" }] },
    }));
    const before = t.events().length;
    await t.changed("p1");
    const after = t.events().slice(before);
    expect(after.find((event) => event.type === "turn.finished")).toMatchObject({ messageId: "r.5", status: "done" });
    const reply = updates(after, "r.5").at(-1);
    expect(reply).toMatchObject({ text: "Done", state: "done" });
    expect(cards(reply)).toEqual([{ title: REF_A.title, html: DOC_A }]);
    expect(updates(after, "5").map((line) => line.displays)).toEqual([undefined]);
    expect(updates(after, "6")).toEqual([]);
    // The same snapshot again changes nothing; the document was read once.
    const quiet = t.events().length;
    await t.changed("p1");
    expect(t.events().slice(quiet).filter((event) => event.type.startsWith("message."))).toEqual([]);
    expect(t.reads).toEqual([`p1/${REF_A.id}`]);
    await t.client.stop();
  });

  it("keeps a reply that has cards but no words (CS-14)", async () => {
    const docs = new Map([[`p1/${REF_A.id}`, DOC_A]]);
    const snapshots = new Map([["main", snapshotOf(MAIN)], ["p1", snapshotOf(P1)]]);
    const t = rig(docs, snapshots);
    await t.start();
    await t.ask({ type: "chat.snapshot", botId: "p1" });
    snapshots.set("p1", snapshotOf(P1, {
      messages: [{ id: 5, role: "user", text: "plot" }],
      coordinator: { halted: false, live: { messageId: 5, text: "", cancelling: false }, recent: [{ messageId: 5, status: "running" }] },
    }));
    await t.changed("p1");
    snapshots.set("p1", snapshotOf(P1, {
      messages: [{ id: 5, role: "user", text: "plot" }, { id: 6, role: "coordinator", text: "", htmlRenders: [REF_A] }],
      coordinator: { halted: false, recent: [{ messageId: 5, status: "completed" }] },
    }));
    const before = t.events().length;
    await t.changed("p1");
    const after = t.events().slice(before);
    expect(after.some((event) => event.type === "message.removed")).toBe(false);
    expect(cards(updates(after, "r.5").at(-1))).toEqual([{ title: REF_A.title, html: DOC_A }]);
    await t.client.stop();
  });

  it("brings older lines' cards back with chat.history, and a new window's snapshot restores every card", async () => {
    const docs = new Map([[`p1/${REF_A.id}`, DOC_A], [`p1/${REF_B.id}`, DOC_B]]);
    const all: PilotMessage[] = [
      { id: 1, role: "user", text: "old" }, { id: 2, role: "coordinator", text: "older", htmlRenders: [REF_B] },
      { id: 3, role: "user", text: "new" }, { id: 4, role: "coordinator", text: "newer", htmlRenders: [REF_A] },
    ];
    const snapshots = new Map([["main", snapshotOf(MAIN)], ["p1", snapshotOf(P1, { messages: all })]]);
    const paged = (input: PilotInput): PilotResult | undefined => {
      if (input.type !== "snapshot" || input.id !== "p1") return undefined;
      return input.before === undefined
        ? { ok: true, value: snapshotOf(P1, { messages: all.slice(2), nextBefore: 3 }) }
        : { ok: true, value: snapshotOf(P1, { messages: all.filter((message) => message.id < input.before!), nextBefore: null }) };
    };
    const t = rig(docs, snapshots);
    t.answers.snapshot = paged;
    await t.start();
    const first = chatOf(await t.ask({ type: "chat.snapshot", botId: "p1" }));
    expect(first.chat!.messages.map((message) => [message.id, cards(message)])).toEqual([["3", []], ["4", [{ title: REF_A.title, html: DOC_A }]]]);
    const older = await t.ask({ type: "chat.history", botId: "p1", before: "3" }) as { messages: MessageView[] };
    expect(older.messages.map((message) => [message.id, cards(message)])).toEqual([["1", []], ["2", [{ title: REF_B.title, html: DOC_B }]]]);
    await t.client.stop();

    // A new window (the app restarted): its first snapshot draws the same cards from Core v5's rows alone.
    const again = rig(docs, snapshots);
    await again.start();
    const reloaded = chatOf(await again.ask({ type: "chat.snapshot", botId: "p1" }));
    expect(reloaded.chat!.messages.map((message) => [message.id, cards(message)])).toEqual([
      ["1", []], ["2", [{ title: REF_B.title, html: DOC_B }]], ["3", []], ["4", [{ title: REF_A.title, html: DOC_A }]],
    ]);
    await again.client.stop();
  });

  for (const wait of ["history", "html"] as const) {
    it(`answers chat.history with core_unavailable when the bot goes while its ${wait === "history" ? "page" : "documents"} are read (CS-02)`, async () => {
      const docs = new Map([[`p1/${REF_A.id}`, DOC_A], [`p1/${REF_B.id}`, DOC_B]]);
      const all: PilotMessage[] = [
        { id: 1, role: "user", text: "old" }, { id: 2, role: "coordinator", text: "older", htmlRenders: [REF_B] },
        { id: 3, role: "user", text: "new" }, { id: 4, role: "coordinator", text: "newer", htmlRenders: [REF_A] },
      ];
      const snapshots = new Map([["main", snapshotOf(MAIN)], ["p1", snapshotOf(P1, { messages: all.slice(2), nextBefore: 3 })]]);
      const t = rig(docs, snapshots);
      t.answers.snapshot = (input) => input.type === "snapshot" && input.id === "p1" && input.before !== undefined
        ? { ok: true, value: snapshotOf(P1, { messages: all.slice(0, 2), nextBefore: null }) } : undefined;
      await t.start();
      await t.ask({ type: "chat.snapshot", botId: "p1" });
      let release!: () => void;
      t.hold[wait] = new Promise<void>((done) => { release = done; });
      const answer = t.client.request({ type: "chat.history", botId: "p1", before: "3" });
      await settle();
      // p1 is deleted on Core v5 meanwhile: the list is read again and its track goes.
      snapshots.delete("p1");
      await t.changed("not-a-track-yet");
      expect(t.events().some((event) => event.type === "bot.removed" && event.botId === "p1")).toBe(true);
      release();
      const response = await answer;
      expect(ResponseEnvelope.safeParse(response).success).toBe(true);
      expect(response).toMatchObject({ ok: false, error: { code: "core_unavailable" } });
      await t.client.stop();
    });
  }

  it("never fills one project's line with another project's document", async () => {
    // p2 owns REF_A; p1's row names the same id. Core v5 answers p1's read with 404.
    const docs = new Map([[`p2/${REF_A.id}`, DOC_A]]);
    const t = rig(docs, new Map([
      ["main", snapshotOf(MAIN)],
      ["p1", snapshotOf(P1, { messages: [{ id: 1, role: "coordinator", text: "mine?", htmlRenders: [REF_A] }] })],
      ["p2", snapshotOf(P2, { messages: [{ id: 1, role: "coordinator", text: "mine", htmlRenders: [REF_A] }] })],
    ]));
    await t.start();
    expect(cards(chatOf(await t.ask({ type: "chat.snapshot", botId: "p2" })).chat!.messages[0])).toEqual([{ title: REF_A.title, html: DOC_A }]);
    expect(cards(chatOf(await t.ask({ type: "chat.snapshot", botId: "p1" })).chat!.messages[0])).toEqual([{ title: REF_A.title }]);
    expect(t.reads.sort()).toEqual([`p1/${REF_A.id}`, `p2/${REF_A.id}`]);
    await t.client.stop();
  });

  it("a track without a store shows each card's title", () => {
    const track = new BotTrack(P1);
    const line = track.lineOf({ id: 2, role: "coordinator", text: "x", htmlRenders: [REF_A] }, "2", () => "2026-12-07T00:00:00.000Z");
    expect(cards(line)).toEqual([{ title: REF_A.title }]);
  });
});

// ------------------------------------------------------------------------------------------------
// The card itself, run as the chat runs a component template (jsdom; no window is opened).

function runCard(data: unknown, dark = true) {
  const looks: (() => void)[] = [];
  const page = `<!doctype html><html><head><script>window.ccb = { data: ${JSON.stringify(data)} };</script></head><body>${HTML_RENDER_INFO.template}</body></html>`;
  const dom = new JSDOM(page, {
    runScripts: "dangerously", virtualConsole: new VirtualConsole(),
    beforeParse(window: Window) {
      const media = { get matches() { return dark; }, addEventListener: (_: string, fn: () => void) => { looks.push(fn); } };
      Object.assign(window, { matchMedia: () => media });
      if (!("TextDecoder" in window)) Object.assign(window, { TextDecoder });
    },
  });
  const look = (next: boolean) => { dark = next; for (const fn of looks) fn(); };
  return { dom, window: dom.window, document: dom.window.document, look };
}

describe("the html_render card", () => {
  const card = (html: string) => ({ title: "Sales", html: Buffer.from(html, "utf8").toString("base64") });

  it("puts the document into a frame that may run scripts but has no same origin, forms, popups or top navigation", () => {
    const doc = coreDocument("<p>銷售</p>");
    const { document, window } = runCard(card(doc));
    const frames = document.querySelectorAll("iframe");
    expect(frames).toHaveLength(1);
    const frame = frames[0]!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(frame.getAttribute("aria-label")).toBe("Sales");
    expect(frame.hasAttribute("title")).toBe(false);
    expect(frame.hasAttribute("src")).toBe(false);
    expect(frame.getAttribute("srcdoc")).toBe(doc);
    // The inner frame takes no space until its first measurement or the legacy load fallback.
    expect(frame.style.height).toBe("");
    // The card page's own policy, which the frame inherits besides the document's: no network, no other frames, no workers.
    expect(COMPONENT_CSP.split("; ")).toEqual(expect.arrayContaining(["default-src 'none'", "connect-src 'none'", "child-src 'none'", "worker-src 'none'", "form-action 'none'"]));
    expect(offlineDocument(Buffer.from(frame.getAttribute("srcdoc")!))).not.toBeNull();
    window.close();
  });

  it("resizes only from that frame's own opaque window, bounded to 1–4096 px", () => {
    const { document, window } = runCard(card(DOC_A));
    const frame = document.querySelector("iframe")!;
    const send = (source: unknown, origin: string, data: unknown) =>
      window.dispatchEvent(new window.MessageEvent("message", { source: source as Window, origin, data }));
    send(window, "null", { type: "botling-html-height", height: 800 });
    send(window.parent, "null", { type: "botling-html-height", height: 800 });
    send(frame.contentWindow, "botling-card://page", { type: "botling-html-height", height: 800 });
    send(frame.contentWindow, "null", { type: "botling-html-height", height: "800" });
    send(frame.contentWindow, "null", { type: "botling-html-height", height: 1.5 });
    send(frame.contentWindow, "null", { type: "botling-html-height", height: -1 });
    send(frame.contentWindow, "null", { type: "other", height: 800 });
    expect(frame.style.height).toBe("");
    send(frame.contentWindow, "null", { type: "botling-html-height", height: 300 });
    expect(frame.style.height).toBe("300px");
    send(frame.contentWindow, "null", { type: "botling-html-height", height: 0 });
    expect(frame.style.height).toBe("1px");
    send(frame.contentWindow, "null", { type: "botling-html-height", height: 80_000 });
    expect(frame.style.height).toBe(`${HTML_MAX_HEIGHT}px`);
    // A frame with no window (not attached, or gone): a message with no source is not taken for it. jsdom cannot tear an
    // iframe's window down and close the page after, so its window is made null here.
    Object.defineProperty(frame, "contentWindow", { configurable: true, get: () => null });
    send(null, "null", { type: "botling-html-height", height: 300 });
    expect(frame.style.height).toBe(`${HTML_MAX_HEIGHT}px`);
    // Its own window back, which jsdom's close() closes.
    delete (frame as { contentWindow?: unknown }).contentWindow;
    window.close();
  });

  it.each([false, true])("uses the legacy fallback only when no height arrived (measured: %s)", measured => {
    const { document, window } = runCard(card(DOC_A));
    try {
      const frame = document.querySelector("iframe")!;
      const timer = vi.spyOn(window, "setTimeout");
      frame.dispatchEvent(new window.Event("load"));
      expect(frame.style.height).toBe("");
      const [fallback] = timer.mock.calls[0]!;
      expect(typeof fallback).toBe("function");
      if (typeof fallback !== "function") throw new Error("missing fallback");
      if (measured) window.dispatchEvent(new window.MessageEvent("message", {
        source: frame.contentWindow, origin: "null", data: { type: "botling-html-height", height: 300 },
      }));
      fallback();
      expect(frame.style.height).toBe(measured ? "300px" : "160px");
    } finally {
      window.close();
    }
  });

  it("relays Escape only from the enlarged attachment and adds its listener after the offline policy", () => {
    for (const expanded of [false, true]) {
      const { document, window } = runCard({ ...card(DOC_A), expanded });
      const frame = document.querySelector("iframe")!;
      const html = frame.srcdoc;
      expect(offlineDocument(Buffer.from(html))).not.toBeNull();
      if (expanded) expect(html.indexOf("botling-html-escape")).toBeGreaterThan(html.indexOf("Content-Security-Policy"));
      else expect(html).toBe(DOC_A);

      const relay = vi.spyOn(window, "postMessage");
      const send = (source: Window | null) => window.dispatchEvent(new window.MessageEvent("message", {
        source, origin: "null", data: { type: "botling-html-escape" },
      }));
      send(window);
      expect(relay).not.toHaveBeenCalled();
      send(frame.contentWindow);
      if (expanded) expect(relay).toHaveBeenCalledExactlyOnceWith({ ccb: "html-render-escape" }, "*");
      else expect(relay).not.toHaveBeenCalled();
      relay.mockRestore();
      window.close();
    }
  });

  it.each([
    { key: "Enter", isComposing: false, closes: false },
    { key: "Escape", isComposing: true, closes: false },
    { key: "Escape", isComposing: false, closes: true },
  ])("runs the injected shortcut for $key (composing: $isComposing)", ({ key, isComposing, closes }) => {
    const outer = runCard({ ...card(DOC_A), expanded: true });
    try {
      // jsdom does not execute srcdoc itself. Run the exact injected document in its own window.
      const inner = new JSDOM(outer.document.querySelector("iframe")!.srcdoc, {
        runScripts: "dangerously", virtualConsole: new VirtualConsole(), beforeParse() {},
      }).window;
      try {
        const send = vi.spyOn(inner.parent, "postMessage");
        inner.document.body.dispatchEvent(new inner.KeyboardEvent("keydown", { key, isComposing, bubbles: true }));
        if (closes) expect(send).toHaveBeenCalledExactlyOnceWith({ type: "botling-html-escape" }, "*");
        else expect(send).not.toHaveBeenCalled();
      } finally {
        inner.close();
      }
    } finally {
      outer.window.close();
    }
  });

  it("follows the chat's light and dark look", () => {
    const { document, window, look } = runCard(card(DOC_A), false);
    const frame = document.querySelector("iframe")!;
    expect(frame.style.colorScheme).toBe("light");
    look(true);
    expect(frame.style.colorScheme).toBe("dark");
    look(false);
    expect(frame.style.colorScheme).toBe("light");
    window.close();
  });

  it("shows the title and a note, and no frame, for a card without a readable document", () => {
    for (const data of [{ title: "Sales" }, { title: "Sales", html: "%%%not base64" }, { title: "Sales", html: Buffer.from([0xff, 0xfe]).toString("base64") }]) {
      const { document, window } = runCard(data);
      expect(document.querySelector("iframe")).toBeNull();
      const note = document.querySelector(".hr-note")!;
      expect(note.textContent).toBe("Sales：無法載入這個視覺內容");
      expect(note.querySelector("svg")).not.toBeNull();
      window.close();
    }
  });
});
