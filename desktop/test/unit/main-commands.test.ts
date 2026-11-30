// The origin check on the app page's IPC is a permission boundary (CS-03, CS-12): a message from anything but the app's own
// top frame is refused before ANY command (local or core) runs, and a command main does not own is refused too.
// Plain objects stand in for Electron; the post handler is the real one (src/main/commands/post.ts).
import { describe, expect, it, vi } from "vitest";
import { MAIN_COMMANDS, PROTOCOL_VERSION, RENDERER_COMMANDS } from "../../src/contract";
import { APP_ORIGIN, createAppFrameGuard } from "../../src/main/commands/origin";
import { createPostHandler, parseRequestVia, type PostEvent } from "../../src/main/commands/post";
import { tableOf } from "../../src/main/commands/table";

const ORIGIN = APP_ORIGIN;
const BOT = "bot-1";
const rect = { x: 0, y: 0, width: 10, height: 10 };

/** One valid payload for each of the 21 local commands (the positive control below proves each parses). */
const PAYLOADS: Record<string, Record<string, unknown>> = {
  "storage.add": { botId: BOT, paths: ["/tmp/a"], urls: [] },
  "storage.pick": { botId: BOT },
  "storage.open": { botId: BOT, id: "row-1" },
  "storage.drag": { botId: BOT, id: "row-1" },
  "card.page": { html: "<p>x</p>" },
  "files.pick": { botId: BOT },
  "projects.pick": {},
  "result.open": { botId: BOT, url: "/tmp/a.html" },
  "link.open": { botId: BOT, url: "https://example.com/" },
  "link.drag": { botId: BOT, url: "file:///tmp/a.txt" },
  "worker.file": { botId: BOT, subagentId: "w1", path: "a.txt" },
  "component.report": { botId: BOT, name: "card", text: "t", images: [], rect: null, problem: false },
  "plugins.noteSnapshot": { name: "botling.note", botId: BOT, rect },
  "plugins.openLink": { name: "botling.note", botId: BOT, href: "a.md" },
  "chat.feedback": { botId: BOT, messageId: "m1", text: "t", images: [], rect: null },
  "doctor.copy": { tool: "claude" },
  "updates.check": { manual: true },
  "updates.open": {},
  "updates.stage": {},
  "updates.restart": {},
  "chat.reloadPage": {},
};

const envelope = (id: string, cmd: unknown) => ({ v: PROTOCOL_VERSION, id, cmd });

function setup(options: { shotMode?: boolean } = {}) {
  const mainFrame = { url: `${ORIGIN}/index.html` };
  const sent: unknown[] = [];
  const makeSender = (id: number, frame = mainFrame) => ({ id, mainFrame: frame, isDestroyed: () => false, send: (_channel: string, message: unknown) => sent.push(message) });
  const sender = makeSender(7);
  const appContents = new Set([7]);
  const notes: string[] = [];
  const core = {
    cancel: vi.fn(),
    request: vi.fn(async (cmd: { type: string }, id?: string) => ({ v: PROTOCOL_VERSION, id: id ?? "core", ok: true as const, result: { from: "core", type: cmd.type } })),
  };
  const handlers = Object.fromEntries([...MAIN_COMMANDS].map((type) => [type, vi.fn(async () => ({ ran: type }))]));
  const post = createPostHandler({
    appContents, note: (entry) => notes.push(entry), core: core as never,
    commands: tableOf([handlers as never]), shotMode: options.shotMode ?? false, shotWebSpecs: () => ["spec"], milestone: () => {},
  });
  const event = (over: Record<string, unknown> = {}) => ({ sender, senderFrame: mainFrame, ...over }) as never as PostEvent;
  // Lets every promise callback queued so far run (no timer): the handler's replies are all microtasks.
  const settle = () => new Promise<void>((done) => setImmediate(done));
  const handlerCalls = () => Object.values(handlers).reduce((sum, handler) => sum + handler.mock.calls.length, 0);
  return { post, event, sender, makeSender, mainFrame, sent, notes, core, handlers, handlerCalls, settle, appContents };
}

describe("the origin check (createAppFrameGuard)", () => {
  it("the app origin is the one the app protocol serves", () => {
    expect(APP_ORIGIN).toBe("app://botling");
  });

  const build = () => {
    const mainFrame = { url: `${ORIGIN}/index.html` };
    const notes: string[] = [];
    const guard = createAppFrameGuard({ appContents: new Set([7]), appOrigin: ORIGIN, note: (entry) => notes.push(entry) });
    return { mainFrame, notes, guard };
  };

  it("accepts the app page's own top frame in an app window", () => {
    const { mainFrame, guard, notes } = build();
    expect(guard({ sender: { id: 7, mainFrame }, senderFrame: mainFrame })).toBe(true);
    expect(notes).toEqual([]);
  });

  it("refuses a missing sender frame (null or undefined)", () => {
    const { mainFrame, guard, notes } = build();
    expect(guard({ sender: { id: 7, mainFrame }, senderFrame: null })).toBe(false);
    expect(guard({ sender: { id: 7, mainFrame }, senderFrame: undefined })).toBe(false);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("an unknown frame");
  });

  it("refuses when the sender frame and the window's main frame are both gone", () => {
    const { guard, notes } = build();
    expect(guard({ sender: { id: 7, mainFrame: null }, senderFrame: null })).toBe(false);
    expect(guard({ sender: { id: 7, mainFrame: undefined }, senderFrame: undefined })).toBe(false);
    expect(notes).toHaveLength(2);
  });

  it("refuses a window that is not one of the app's", () => {
    const { mainFrame, guard } = build();
    expect(guard({ sender: { id: 8, mainFrame }, senderFrame: mainFrame })).toBe(false);
  });

  it("refuses a child frame of the app page", () => {
    const { mainFrame, guard } = build();
    const child = { url: `${ORIGIN}/child.html` };
    expect(guard({ sender: { id: 7, mainFrame }, senderFrame: child })).toBe(false);
  });

  it.each(["https://evil.example/", "https://evil.example/?next=app://botling/index.html", "botling-chat://chat/chat.html", "botling-card://page/1", "app://botling.evil/index.html", "app://botling", "app://other/index.html", ""])(
    "refuses the origin %s even for the app's top frame and records it",
    (url) => {
      const { guard, notes } = build();
      const frame = { url };
      expect(guard({ sender: { id: 7, mainFrame: frame }, senderFrame: frame })).toBe(false);
      expect(notes).toEqual([`refused IPC from ${url} (contents 7)`]);
    },
  );
});

describe("botling:post routes every local command through the origin check", () => {
  it("the fixture covers exactly the local commands, and each is also one the app page may send", () => {
    expect(Object.keys(PAYLOADS).sort()).toEqual([...MAIN_COMMANDS].sort());
    expect([...MAIN_COMMANDS].filter((type) => !RENDERER_COMMANDS.has(type))).toEqual([]);
  });

  it.each(Object.keys(PAYLOADS))("%s: from the app page it runs once; the reply carries its result", async (type) => {
    const w = setup();
    w.post(w.event(), envelope("r1", { type, ...PAYLOADS[type] }));
    await w.settle();
    expect(w.handlers[type]).toHaveBeenCalledTimes(1);
    expect(w.handlers[type]).toHaveBeenCalledWith(expect.objectContaining({ type }), w.sender, undefined);
    expect(w.sent).toEqual([{ v: PROTOCOL_VERSION, id: "r1", ok: true, result: { ran: type } }]);
    expect(w.core.request).not.toHaveBeenCalled();
  });

  const refusals: Array<[string, (w: ReturnType<typeof setup>) => Record<string, unknown>]> = [
    ["a missing sender frame", () => ({ senderFrame: null })],
    ["an undefined sender frame", () => ({ senderFrame: undefined })],
    ["a window that is not the app's", (w) => ({ sender: w.makeSender(99) })],
    ["a child frame", (w) => ({ senderFrame: { url: `${ORIGIN}/child.html` }, sender: w.sender })],
    ["the chat origin", (w) => { const frame = { url: "botling-chat://chat/chat.html" }; return { sender: w.makeSender(7, frame), senderFrame: frame }; }],
    ["a web page", (w) => { const frame = { url: "https://evil.example/" }; return { sender: w.makeSender(7, frame), senderFrame: frame }; }],
    ["a look-alike host", (w) => { const frame = { url: "app://botling.evil/index.html" }; return { sender: w.makeSender(7, frame), senderFrame: frame }; }],
  ];

  describe.each(refusals)("refused for %s", (_name, make) => {
    it.each(Object.keys(PAYLOADS))("%s never runs, and nothing is sent back", async (type) => {
      const w = setup();
      w.post(w.event(make(w)), envelope("r1", { type, ...PAYLOADS[type] }));
      await w.settle();
      expect(w.handlerCalls()).toBe(0);
      expect(w.sent).toEqual([]);
      expect(w.core.request).not.toHaveBeenCalled();
      expect(w.notes).toHaveLength(1);
      expect(w.notes[0]).toMatch(/^refused IPC from /);
    });

    it("also stops a core-bound command, a cancel and a malformed message", async () => {
      const w = setup();
      w.post(w.event(make(w)), envelope("r2", { type: "settings.get" }));
      w.post(w.event(make(w)), { v: PROTOCOL_VERSION, cancel: "r2" });
      w.post(w.event(make(w)), { garbage: true });
      await w.settle();
      expect(w.core.request).not.toHaveBeenCalled();
      expect(w.core.cancel).not.toHaveBeenCalled();
      expect(w.sent).toEqual([]);
      expect(w.notes.every((entry) => entry.startsWith("refused IPC from "))).toBe(true);
    });
  });

  it("an app page command main does not own goes to the core, with its id scoped to the window", async () => {
    const w = setup();
    w.post(w.event(), envelope("r1", { type: "settings.get" }));
    await w.settle();
    expect(w.handlerCalls()).toBe(0);
    expect(w.core.request).toHaveBeenCalledWith({ type: "settings.get" }, "w7.r1");
    expect(w.sent).toEqual([{ v: PROTOCOL_VERSION, id: "r1", ok: true, result: { from: "core", type: "settings.get" } }]);
  });

  it("an unknown command type is refused: no handler, no core call, an error reply", async () => {
    const w = setup();
    w.post(w.event(), envelope("r1", { type: "no.such.command" }));
    await w.settle();
    expect(w.handlerCalls()).toBe(0);
    expect(w.core.request).not.toHaveBeenCalled();
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ id: "r1", ok: false, error: { code: "bad_request" } });
    expect(w.notes[0]).toMatch(/^refused a malformed message/);
  });

  it("a core-only command (not in the renderer's set) is refused as forbidden", async () => {
    const w = setup();
    w.post(w.event(), envelope("r1", { type: "worker.cwd", botId: BOT, subagentId: "w1" }));
    await w.settle();
    expect(w.core.request).not.toHaveBeenCalled();
    expect(w.handlerCalls()).toBe(0);
    expect(w.sent[0]).toMatchObject({ id: "r1", ok: false, error: { code: "forbidden" } });
    expect(w.notes).toEqual(["refused renderer command worker.cwd"]);
  });

  it("a local command with no handler registered is refused, not forwarded to the core", async () => {
    const w = setup();
    const post = createPostHandler({
      appContents: w.appContents, note: (entry) => w.notes.push(entry), core: w.core as never,
      commands: tableOf([]), shotMode: false, shotWebSpecs: () => [], milestone: () => {},
    });
    post(w.event(), envelope("r1", { type: "updates.open" }));
    await w.settle();
    expect(w.core.request).not.toHaveBeenCalled();
    expect(w.sent).toEqual([{ v: PROTOCOL_VERSION, id: "r1", ok: false, error: { code: "bad_request", message: "main does not handle updates.open" } }]);
  });

  it("a handler's not_found code reaches the reply; any other failure is bad_request", async () => {
    const w = setup();
    w.handlers["updates.open"]!.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "not_found" }));
    w.handlers["updates.stage"]!.mockRejectedValueOnce(new Error("boom"));
    w.post(w.event(), envelope("a", { type: "updates.open" }));
    w.post(w.event(), envelope("b", { type: "updates.stage" }));
    await w.settle();
    expect(w.sent).toEqual([
      { v: PROTOCOL_VERSION, id: "a", ok: false, error: { code: "not_found", message: "gone" } },
      { v: PROTOCOL_VERSION, id: "b", ok: false, error: { code: "bad_request", message: "boom" } },
    ]);
  });

  it("a cancel from the app page is passed to the core with the window-scoped id", () => {
    const w = setup();
    w.post(w.event(), { v: PROTOCOL_VERSION, cancel: "r9" });
    expect(w.core.cancel).toHaveBeenCalledWith("w7.r9");
  });

  it("a reply to a destroyed window is dropped, not thrown", async () => {
    const w = setup();
    w.sender.isDestroyed = () => true;
    expect(() => w.post(w.event(), envelope("r1", { type: "updates.open" }))).not.toThrow();
    await w.settle();
    expect(w.handlers["updates.open"]).toHaveBeenCalledTimes(1);
    expect(w.sent).toEqual([]);
  });

  it("outside a component shot, plugins.web goes to the core like any other command", async () => {
    const w = setup();
    w.post(w.event(), envelope("r1", { type: "plugins.web" }));
    await w.settle();
    expect(w.core.request).toHaveBeenCalledWith({ type: "plugins.web" }, "w7.r1");
  });

  it("a component shot answers plugins.web itself and starts no core request", async () => {
    const w = setup({ shotMode: true });
    w.post(w.event(), envelope("r1", { type: "plugins.web" }));
    await w.settle();
    expect(w.core.request).not.toHaveBeenCalled();
    expect(w.sent).toEqual([{ v: PROTOCOL_VERSION, id: "r1", ok: true, result: { specs: ["spec"] } }]);
  });
});

describe("the plugin attribution (via) that rides beside a command", () => {
  it("is passed to the handler only when it is exactly { plugin: <name> }", async () => {
    const w = setup();
    w.post(w.event(), envelope("r1", { type: "plugins.noteSnapshot", ...PAYLOADS["plugins.noteSnapshot"] }), { plugin: "botling.note" });
    await w.settle();
    expect(w.handlers["plugins.noteSnapshot"]).toHaveBeenCalledWith(expect.anything(), w.sender, { plugin: "botling.note" });
  });

  it.each([null, "botling.note", ["botling.note"], { plugin: "Bad Name" }, { plugin: "x", extra: 1 }, { plugin: 1 }, {}])(
    "a malformed via %j refuses the command before it runs",
    async (via) => {
      const w = setup();
      w.post(w.event(), envelope("r1", { type: "plugins.noteSnapshot", ...PAYLOADS["plugins.noteSnapshot"] }), via);
      await w.settle();
      expect(w.handlerCalls()).toBe(0);
      expect(w.sent[0]).toMatchObject({ id: "r1", ok: false, error: { code: "bad_request" } });
    },
  );

  it("parseRequestVia rejects prototype tricks", () => {
    expect(parseRequestVia(Object.create({ plugin: "x" }))).toBeNull();
    expect(parseRequestVia(JSON.parse('{"__proto__":{"plugin":"x"}}'))).toBeNull();
    // An own `plugin` key on an object that is not plain (a class instance, a custom prototype) is not an attribution either.
    class Attribution { plugin = "botling.note"; }
    expect(parseRequestVia(new Attribution())).toBeNull();
    expect(parseRequestVia(Object.assign(Object.create({ inherited: 1 }), { plugin: "botling.note" }))).toBeNull();
    expect(parseRequestVia(Object.assign(Object.create(null), { plugin: "botling.note" }))).toEqual({ plugin: "botling.note" });
  });
});

describe("the command table", () => {
  it("answers only the types it was given and refuses a type given twice", async () => {
    const run = vi.fn(async () => "ok");
    const table = tableOf([{ "updates.open": run }, { "updates.stage": run }]);
    expect(table.types().sort()).toEqual(["updates.open", "updates.stage"]);
    expect(table.has("updates.open")).toBe(true);
    for (const type of ["updates.check", "constructor", "__proto__", "toString"]) expect(table.has(type), type).toBe(false);
    await expect(table.run({ type: "constructor" } as never, {} as never)).rejects.toThrow("main does not handle constructor");
    expect(() => tableOf([{ "updates.open": run }, { "updates.open": run }])).toThrow(/handled twice/);
  });
});

