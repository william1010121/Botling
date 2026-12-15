// Live sources as plugins reach them: the `live.*` rows of the plugin host API (the "exec" gate, the view id, the world's
// answer), the research tickets' `--watch` (CLI, store, the program part's "live" / "liveStop"), and the web side's
// "only while visible" (plugin-sdk/live.ts, the tab's liveTickets) with a fake observer and clock.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LIVE_API } from "../../src/contract/plugin-api/live";
import { PLUGIN_API_TABLE } from "../../src/contract/plugin-api-table";
import { LIVE_VIEW_SOURCES, type LiveReading } from "../../src/contract/live-source";
import { TABLE_HANDLERS } from "../../src/core/plugins/handlers";
import { asked, needs } from "../../src/core/plugins/host-events";
import type { InstalledPlugin } from "../../src/core/plugins/registry";
import { requested, type RequestHost } from "../../src/core/plugins/requests";
import { whileVisible, type VisibilityWorld } from "../../plugin-sdk/live";
import { parseCommand } from "../../builtin-plugins/botling.tickets/src/args";
import { activate, watchedSources } from "../../builtin-plugins/botling.tickets/src/host";
import { allowHost, liveTickets, sourceLabels } from "../../builtin-plugins/botling.tickets/src/live";
import { addStep, answerQuestion, askQuestion, createTicket, listTickets } from "../../builtin-plugins/botling.tickets/src/store";
import { tempDir } from "../helpers";

const LOG = "ssh:howard-32:~/runs/3537/train.log";
const reading = (source: string, status: LiveReading["status"] = "ok"): LiveReading =>
  ({ source, status, progress: null, error: null, readAt: 1, approval: null });

describe("the live.* rows", () => {
  const PLUGINS: Record<string, string[]> = { "with.exec": ["exec"], "files.only": ["bots", "files"] };
  function setup(world: { live?: unknown } = {}) {
    const calls: unknown[][] = [];
    const live = "live" in world ? world.live : {
      watch: (owner: string, view: string, bot: string, sources: string[]) => { calls.push(["watch", owner, view, bot, sources]); return sources.map((source) => reading(source)); },
      unwatch: (owner: string, view: string) => { calls.push(["unwatch", owner, view]); },
    };
    const plugin = (name: string): InstalledPlugin => ({
      builtIn: false, enabled: true, folder: ".", failure: null, installedFrom: null,
      manifest: { name, version: "1.0.0", ccb: { host: "dist/host.mjs", permissions: PLUGINS[name]! } },
    });
    const host = {
      options: { world: { live } },
      codeOf: () => undefined,
      loaded: (name: unknown) => (typeof name === "string" && Object.hasOwn(PLUGINS, name) ? plugin(name) : null),
      needs(this: RequestHost, p: InstalledPlugin, capability: string, what: string) { return needs.call(this as never, p, capability, what); },
      asked(this: RequestHost, schema: never, params: unknown, owner?: string) { return asked.call(this as never, schema, params, owner); },
    };
    return { calls, ask: (method: string, params: unknown) => requested.call(host as unknown as RequestHost, method, params) };
  }

  it("are two rows that need \"exec\"", () => {
    expect(Object.keys(LIVE_API).sort()).toEqual(["live.unwatch", "live.watch"]);
    for (const method of Object.keys(LIVE_API)) expect(PLUGIN_API_TABLE[method as keyof typeof PLUGIN_API_TABLE]).toEqual({ permission: "exec", what: "Watching live sources" });
  });

  it("reach the world as the calling plugin, and answer what it gave", async () => {
    const env = setup();
    expect(await env.ask("live.watch", { plugin: "with.exec", bot: "main", view: "v1", sources: [LOG] })).toEqual([reading(LOG)]);
    expect(await env.ask("live.unwatch", { plugin: "with.exec", view: "v1" })).toBeNull();
    expect(env.calls).toEqual([["watch", "with.exec", "v1", "main", [LOG]], ["unwatch", "with.exec", "v1"]]);
    expect(TABLE_HANDLERS["live.watch"].result.safeParse([reading(LOG, "approve")]).success).toBe(true);
    expect(TABLE_HANDLERS["live.watch"].result.safeParse([{ source: LOG }]).success).toBe(false);
  });

  it("refuse a plugin without \"exec\", before the world is asked", async () => {
    const env = setup();
    await expect(env.ask("live.watch", { plugin: "files.only", bot: "main", view: "v1", sources: [LOG] })).rejects.toThrow('Watching live sources needs the "exec" permission in package.json.');
    await expect(env.ask("live.unwatch", { plugin: "files.only", view: "v1" })).rejects.toThrow('needs the "exec" permission');
    expect(env.calls).toEqual([]);
  });

  it("refuse a view id that is not one word, more than 20 sources, and a world without live sources", async () => {
    const env = setup();
    for (const view of ["", "a/b", "../x", "a b", "x".repeat(65)]) {
      await expect(env.ask("live.watch", { plugin: "with.exec", bot: "main", view, sources: [] }), view).rejects.toThrow("Not a request a plugin can make");
    }
    await expect(env.ask("live.watch", { plugin: "with.exec", bot: "main", view: "v", sources: Array.from({ length: 21 }, (_, i) => `${i}.log`) })).rejects.toThrow("Not a request");
    expect(env.calls).toEqual([]);
    const none = setup({ live: undefined });
    await expect(none.ask("live.watch", { plugin: "with.exec", bot: "main", view: "v", sources: [] })).rejects.toThrow("Live sources are not available here.");
    await expect(none.ask("live.unwatch", { plugin: "with.exec", view: "v" })).rejects.toThrow("Live sources are not available here.");
  });
});

describe("the ticket CLI's --watch", () => {
  it("goes with step, takes a source or off, and refuses a bad host", () => {
    expect(parseCommand(["step", "T-01", "3/5", "單卡 job 3537 已送出", "--watch", LOG]).run).toEqual({ command: "step", id: "T-01", step: "3/5", note: "單卡 job 3537 已送出", watch: LOG });
    expect(parseCommand(["step", "T-01", "3/5", "n", "--watch", "off"]).run).toMatchObject({ watch: null });
    expect(parseCommand(["step", "T-01", "3/5", "n"]).run).not.toHaveProperty("watch");
    expect(() => parseCommand(["report", "T-01", "--watch", LOG])).toThrow("--watch goes with step.");
    expect(() => parseCommand(["step", "T-01", "3/5", "n", "--watch", "ssh:-oProxyCommand=x:/a"])).toThrow("needs a host");
  });
  it("repeats for runs side by side; off with sources sets them anew; every source is checked", () => {
    const V3 = "ssh:howard-32:~/runs/ocr-v3/train.log";
    expect(parseCommand(["step", "T-01", "3/5", "n", "--watch", LOG, "--watch", V3]).run).toMatchObject({ watch: [LOG, V3] });
    expect(parseCommand(["step", "T-01", "3/5", "n", "--watch", "off", "--watch", V3]).run).toMatchObject({ watch: { clear: true, add: [V3] } });
    expect(parseCommand(["step", "T-01", "3/5", "n", "--watch", V3, "--watch", "off"]).run).toMatchObject({ watch: { clear: true, add: [V3] } });
    expect(() => parseCommand(["step", "T-01", "3/5", "n", "--watch", LOG, "--watch", "ssh:-x:/a"])).toThrow("needs a host");
  });
});

async function project() {
  const folder = tempDir("live-tickets");
  const ticket = await createTicket(folder, { requestId: randomUUID(), text: "SPD 還要多久？", type: "想測的想法", parentId: null });
  return { folder, id: ticket.id };
}

describe("a ticket's watch", () => {
  const sources = (ticket: { watch?: { source: string }[] }) => (ticket.watch ?? []).map(watch => watch.source);
  it("is kept across steps, added to by another --watch, cleared by off; refused when invalid", async () => {
    const { folder, id } = await project();
    const first = await addStep(folder, id, "3/5", "job sent", { watch: LOG });
    expect(first.watch).toEqual([expect.objectContaining({ source: LOG, q: 1 })]);
    expect(sources(await addStep(folder, id, "4/5", "half way"))).toEqual([LOG]);
    expect(sources(await addStep(folder, id, "4/5", "half way", { watch: "runs/b.log" }))).toEqual([LOG, "runs/b.log"]);
    expect(() => addStep(folder, id, "4/5", "x", { watch: "ssh:-x:/a" })).toThrow("needs a host");
    expect(() => addStep(folder, id, "4/5", "x", { watch: ["runs/c.log", "ssh:-x:/a"] })).toThrow("needs a host");
    expect(sources(listTickets(folder)[0]!)).toEqual([LOG, "runs/b.log"]);
    expect((await addStep(folder, id, "5/5", "done", { watch: null })).watch).toBeUndefined();
  });

  it("names a source once, keeps its place, sets them anew after off, and holds at most LIVE_VIEW_SOURCES", async () => {
    const { folder, id } = await project();
    const two = await addStep(folder, id, "3/5", "two runs", { watch: [LOG, "runs/b.log", LOG] });
    expect(sources(two)).toEqual([LOG, "runs/b.log"]);
    // The same step again changes nothing (no new time on the ticket or its sources).
    const again = await addStep(folder, id, "3/5", "two runs", { watch: ["runs/b.log", LOG] });
    expect(again.watch).toEqual(two.watch);
    expect(again.updatedAt).toBe(two.updatedAt);
    expect(sources(await addStep(folder, id, "4/5", "v3 only", { watch: { clear: true, add: ["runs/c.log"] } }))).toEqual(["runs/c.log"]);
    const full = Array.from({ length: LIVE_VIEW_SOURCES }, (_, i) => `runs/${i}.log`);
    expect(sources(await addStep(folder, id, "4/5", "many", { watch: { clear: true, add: full } }))).toEqual(full);
    await expect(addStep(folder, id, "4/5", "one more", { watch: "runs/x.log" })).rejects.toThrow(`at most ${LIVE_VIEW_SOURCES}`);
    expect(sources(listTickets(folder)[0]!)).toEqual(full);
  });

  it("moves a source named for a later question to it, and lets go of an answered question's sources on the next change", async () => {
    const { folder, id } = await project();
    await addStep(folder, id, "3/5", "job sent", { watch: [LOG, "runs/b.log"] });
    await answerQuestion(folder, id, { q: 1, text: "約兩小時。" });
    await askQuestion(folder, { requestId: randomUUID(), text: "再跑一次？", id });
    const next = await addStep(folder, id, "1/2", "rerun", { q: 2, watch: "runs/b.log" });
    expect(next.watch).toEqual([expect.objectContaining({ source: "runs/b.log", q: 2 })]);
  });

  it("moves a source named again for another open question to it, keeping it once and in its place", async () => {
    const { folder, id } = await project();
    await askQuestion(folder, { requestId: randomUUID(), text: "第二題", id });
    const first = await addStep(folder, id, "1/3", "two runs", { watch: [LOG, "runs/b.log"] });
    expect(first.watch!.map(watch => [watch.source, watch.q])).toEqual([[LOG, 1], ["runs/b.log", 1]]);
    const moved = await addStep(folder, id, "1/2", "for Q2", { q: 2, watch: LOG });
    expect(moved.watch!.map(watch => [watch.source, watch.q])).toEqual([[LOG, 2], ["runs/b.log", 1]]);
    expect(watchedSources(moved)).toEqual([LOG, "runs/b.log"]);
  });

  it("reads a ticket written with one source (before several) as a list of one, and writes it as a list on its next change", async () => {
    const { folder, id } = await project();
    await addStep(folder, id, "3/5", "job sent", { watch: LOG });
    const file = join(folder, ".bot", "tickets", id, "ticket.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.ticket.watch = stored.ticket.watch[0];
    writeFileSync(file, JSON.stringify(stored));
    expect(listTickets(folder)[0]!.watch).toEqual([expect.objectContaining({ source: LOG, q: 1 })]);
    await addStep(folder, id, "4/5", "half way", { watch: "runs/b.log" });
    expect(JSON.parse(readFileSync(file, "utf8")).ticket.watch.map((watch: { source: string }) => watch.source)).toEqual([LOG, "runs/b.log"]);
    // A list that names a source twice, none, or more than LIVE_VIEW_SOURCES is not a ticket.
    const tooMany = Array.from({ length: LIVE_VIEW_SOURCES + 1 }, (_, i) => ({ ...stored.ticket.watch, source: `runs/${i}.log` }));
    for (const watch of [[stored.ticket.watch, stored.ticket.watch], [], tooMany]) {
      writeFileSync(file, JSON.stringify({ ...stored, ticket: { ...stored.ticket, watch } }));
      expect(() => listTickets(folder)).toThrow("is invalid");
    }
  });

  it("is read only while the question it was named for is open", async () => {
    const { folder, id } = await project();
    const ticket = await addStep(folder, id, "3/5", "job sent", { watch: [LOG, "runs/b.log"] });
    expect(watchedSources(ticket)).toEqual([LOG, "runs/b.log"]);
    const answered = await answerQuestion(folder, id, { q: 1, text: "約兩小時。" });
    expect(watchedSources(answered)).toEqual([]);
    expect(watchedSources({ ...ticket, watch: undefined })).toEqual([]);
  });
});

describe("sourceLabels", () => {
  it("names each source by its file, with the folders it takes to tell them apart, and the host when only that differs", () => {
    const labels = (list: string[]) => [...sourceLabels(list).values()];
    expect(labels(["ssh:howard-32:~/runs/ocr-v2/train.log", "ssh:howard-32:~/runs/ocr-v3/train.log"])).toEqual(["ocr-v2/train.log", "ocr-v3/train.log"]);
    expect(labels(["runs/a.log", "/x/runs/b.log"])).toEqual(["a.log", "b.log"]);
    expect(labels(["ssh:a:~/r/t.log", "ssh:b:~/r/t.log"])).toEqual(["a:r/t.log", "b:r/t.log"]);
    expect(labels(["ssh:h:~/" + "x".repeat(80) + ".log"])[0]).toMatch(/^….{39}$/u);
  });
});

describe("the tab's program part: live and liveStop", () => {
  async function host() {
    const { folder, id } = await project();
    const exposed = new Map<string, (input: unknown) => Promise<unknown>>();
    const watched: unknown[][] = [], stopped: string[] = [];
    const api = {
      subscriptions: [] as unknown[],
      plugin: { dir: "/plugin" },
      bots: { list: async () => [{ id: "bot", role: "manager" }], folder: async () => folder },
      ui: { expose: (name: string, fn: (input: unknown) => Promise<unknown>) => { exposed.set(name, fn); return () => {}; } },
      live: {
        watch: async (bot: string, view: string, sources: string[]) => { watched.push([bot, view, sources]); return sources.map((source) => reading(source)); },
        unwatch: async (view: string) => { stopped.push(view); },
      },
      tickets: { workerCapacity: async () => null, deliver: async () => "sent" },
    };
    activate(api as never);
    return { folder, id, call: (name: string, input: object) => exposed.get(name)!({ botId: "bot", ...input }), watched, stopped };
  }

  it("watches the shown tickets' own sources (never one the view names), by ticket id", async () => {
    const { folder, id, call, watched } = await host();
    expect(await call("live", { view: "v1", ids: [id] })).toEqual({});
    expect(watched).toEqual([["bot", "v1", []]]);
    await addStep(folder, id, "3/5", "job sent", { watch: LOG });
    expect(await call("live", { view: "v1", ids: [id, "T-99"] })).toEqual({ [id]: [reading(LOG)] });
    expect(watched.at(-1)).toEqual(["bot", "v1", [LOG]]);
    await expect(call("live", { view: "v1", ids: [id], sources: ["ssh:evil:/etc/passwd"] })).resolves.toEqual({ [id]: [reading(LOG)] });
    expect(watched.at(-1)).toEqual(["bot", "v1", [LOG]]);
    await expect(call("live", { view: "../x", ids: [id] })).rejects.toThrow();
  });

  it("liveStop unwatches the view", async () => {
    const { call, stopped } = await host();
    await call("liveStop", { view: "v1" });
    expect(stopped).toEqual(["v1"]);
  });

  it("is only for the project's coordinator", async () => {
    const { call } = await host();
    await expect(call("live", { botId: "stranger", view: "v1", ids: [] })).rejects.toThrow("專案主 bot");
  });
});

/** A page and an observer the test moves by hand, and a clock that runs only when told. */
function fakeWorld() {
  let onChange: ((value: boolean) => void) | null = null;
  const listeners = new Set<() => void>();
  const intervals = new Map<number, () => void>();
  let next = 1, disconnected = false;
  const world: VisibilityWorld = {
    doc: {
      hidden: false,
      addEventListener: (_type, fn) => { listeners.add(fn); },
      removeEventListener: (_type, fn) => { listeners.delete(fn); },
    },
    observe: (_element, fn) => { onChange = fn; return { observe: () => {}, disconnect: () => { disconnected = true; } }; },
    setInterval: (fn) => { intervals.set(next, fn); return next++; },
    clearInterval: (handle) => { intervals.delete(handle as number); },
  };
  return {
    world,
    onScreen: (value: boolean) => onChange!(value),
    pageHidden: (value: boolean) => { (world.doc as { hidden: boolean }).hidden = value; for (const fn of [...listeners]) fn(); },
    beat: () => { for (const fn of [...intervals.values()]) fn(); },
    running: () => intervals.size,
    listening: () => listeners.size,
    disconnected: () => disconnected,
  };
}

describe("whileVisible", () => {
  it("ticks only while on screen and the page is shown, and says hidden once when either stops", () => {
    const page = fakeWorld();
    const tick = vi.fn(), hidden = vi.fn();
    const stop = whileVisible({} as Element, tick, hidden, { world: page.world });
    page.beat();
    expect(tick).not.toHaveBeenCalled();
    page.onScreen(true);
    expect(tick).toHaveBeenCalledTimes(1);
    page.beat();
    expect(tick).toHaveBeenCalledTimes(2);
    page.onScreen(true);
    expect(page.running()).toBe(1);
    page.pageHidden(true);
    expect(hidden).toHaveBeenCalledTimes(1);
    expect(page.running()).toBe(0);
    page.beat();
    expect(tick).toHaveBeenCalledTimes(2);
    page.pageHidden(false);
    expect(tick).toHaveBeenCalledTimes(3);
    page.onScreen(false);
    expect(hidden).toHaveBeenCalledTimes(2);
    page.onScreen(true);
    stop();
    expect(hidden).toHaveBeenCalledTimes(3);
    expect(page.running()).toBe(0);
    expect(page.listening()).toBe(0);
    expect(page.disconnected()).toBe(true);
    stop();
    expect(hidden).toHaveBeenCalledTimes(3);
  });
});

describe("liveTickets (the tab's web side)", () => {
  it("asks for the shown ids while visible, shows the readings, and stops the view when hidden", async () => {
    const page = fakeWorld();
    const calls: [string, Record<string, unknown>][] = [];
    const call = async (method: string, params: object = {}) => {
      calls.push([method, params as Record<string, unknown>]);
      return method === "live" ? { "T-01": [reading(LOG)] } : null;
    };
    const show = vi.fn();
    const stop = liveTickets(call, {} as Element, () => ["T-01"], show, { world: page.world });
    expect(calls).toEqual([]);
    page.onScreen(true);
    await vi.waitFor(() => expect(show).toHaveBeenCalledWith({ "T-01": [reading(LOG)] }));
    const view = calls[0]![1].view as string;
    expect(view).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(calls[0]).toEqual(["live", { view, ids: ["T-01"] }]);
    page.onScreen(false);
    expect(calls.at(-1)).toEqual(["liveStop", { view }]);
    page.beat();
    expect(calls.filter(([method]) => method === "live")).toHaveLength(1);
    stop();
  });

  it("hidden while a call is under way: lets go again after it, and shows nothing it brought", async () => {
    const page = fakeWorld();
    const calls: string[] = [];
    let finish!: (value: unknown) => void;
    const call = (method: string) => {
      calls.push(method);
      return method === "live" ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve(null);
    };
    const show = vi.fn();
    liveTickets(call, {} as Element, () => ["T-01"], show, { world: page.world });
    page.onScreen(true);
    page.onScreen(false);
    expect(calls).toEqual(["live", "liveStop"]);
    finish({ "T-01": [reading(LOG)] });
    await vi.waitFor(() => expect(calls).toEqual(["live", "liveStop", "liveStop"]));
    expect(show).not.toHaveBeenCalled();
  });
});

describe("allowHost (the tab's allow button)", () => {
  const approve: LiveReading = {
    ...reading(LOG, "approve"), readAt: null,
    approval: { host: "howard-32", command: "# Botling live source: ssh howard-32 tail -c 65536 (read only)", folder: "/p" },
  };
  it("asks the app's sheet once for a host to allow, with the bot, command and folder the reading names", async () => {
    const ask = vi.fn(async () => ({ allowed: true }));
    await expect(allowHost(ask, "bot-1", approve)).resolves.toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({
      botId: "bot-1", command: approve.approval!.command, folder: "/p", card: expect.stringContaining("howard-32"), detail: expect.stringContaining("唯讀"),
    }));
  });
  it("is false, asking nothing, for a reading that needs no approval; false when the user does not allow it", async () => {
    const ask = vi.fn(async () => ({ allowed: false }));
    await expect(allowHost(ask, "b", reading(LOG))).resolves.toBe(false);
    await expect(allowHost(ask, "b", { ...approve, approval: null })).resolves.toBe(false);
    expect(ask).not.toHaveBeenCalled();
    await expect(allowHost(ask, "b", approve)).resolves.toBe(false);
    await expect(allowHost(async () => undefined, "b", approve)).resolves.toBe(false);
    await expect(allowHost(async () => ({}), "b", approve)).resolves.toBe(false);
  });
});
