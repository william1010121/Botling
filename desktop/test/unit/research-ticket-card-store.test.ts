// A worker's live progress card, outside the browser: the CLI's --card, the ticket's card (a file that must stay inside the
// project folder, at most LIVE_CARD_LIMIT, read through one checked descriptor), the program part's "card" and "live" (a
// source's tail once per answer, a ticket with a card first), and the core's `tail` lines (cleaned, the newest that fit an
// even share of LIVE_TAILS_BYTES, so the answer fits a frame). The path and size checks are a boundary: each has a test
// that fails when it is removed.
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_TAILS_BYTES, LIVE_TAIL_BYTES, LIVE_VIEW_SOURCES, type LiveReading } from "../../src/contract/live-source";
import { FRAME_LIMIT } from "../../src/protocol/frame";
import { fitLines, tailLines } from "../../src/core/live-sources/progress";
import { LiveSources } from "../../src/core/live-sources/service";
import { TABLE_HANDLERS } from "../../src/core/plugins/handlers";
import { parseCommand } from "../../builtin-plugins/botling.tickets/src/args";
import { activate, shownCard } from "../../builtin-plugins/botling.tickets/src/host";
import { LIVE_CARD_LIMIT } from "../../builtin-plugins/botling.tickets/src/card-file";
import { addStep, answerQuestion, createTicket, listTickets, readCard } from "../../builtin-plugins/botling.tickets/src/store";
import { desktop, tempDir } from "../helpers";

// openSync is spied on (a folder checked before the open); an ES module namespace cannot be, so a plain copy stands in.
vi.mock("node:fs", async original => ({ ...await original<typeof fs>() }));

const LOG = "runs/train.log";
const CARD = ".bot/tickets/T-01/progress.html";
const HTML = "<div id=chart></div><script>botling.onData(d => chart.textContent = d.lines.length)</script>";

async function project() {
  const folder = tempDir("ticket-card");
  const ticket = await createTicket(folder, { requestId: randomUUID(), text: "CER 還要多久？", type: "想測的想法", parentId: null });
  mkdirSync(join(folder, ".bot/tickets", ticket.id), { recursive: true });
  writeFileSync(join(folder, CARD), HTML);
  return { folder, id: ticket.id };
}

describe("the ticket CLI's --card", () => {
  it("goes with step, takes a path or off, and refuses an empty one", () => {
    expect(parseCommand(["step", "T-01", "3/5", "n", "--watch", LOG, "--card", CARD]).run).toEqual({ command: "step", id: "T-01", step: "3/5", note: "n", watch: LOG, card: CARD });
    expect(parseCommand(["step", "T-01", "3/5", "n", "--card", "off"]).run).toMatchObject({ card: null });
    expect(parseCommand(["step", "T-01", "3/5", "n"]).run).not.toHaveProperty("card");
    expect(() => parseCommand(["report", "T-01", "--card", CARD])).toThrow("--card goes with step.");
    expect(() => parseCommand(["step", "T-01", "3/5", "n", "--card", " "])).toThrow("--card takes the path");
  });
});

describe("a ticket's card", () => {
  it("is stored relative to the project, renamed again with a new time, cleared by off, and read whole", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { folder, id } = await project();
      vi.setSystemTime(new Date("2026-12-15T01:00:00Z"));
      const first = await addStep(folder, id, "3/5", "訓練中", { watch: LOG, card: CARD });
      expect(first.card).toEqual({ path: CARD, q: 1, at: "2026-12-15T01:00:00.000Z" });
      expect(readCard(folder, id)).toEqual({ ...first.card, html: HTML });
      // Kept across steps; named again (the worker edited the file): a new time, so the view loads it again.
      expect((await addStep(folder, id, "4/5", "half")).card).toEqual(first.card);
      vi.setSystemTime(new Date("2026-12-15T01:05:00Z"));
      expect((await addStep(folder, id, "4/5", "half", { card: join(folder, CARD) })).card).toEqual({ path: CARD, q: 1, at: "2026-12-15T01:05:00.000Z" });
      expect((await addStep(folder, id, "4/5", "half", { card: null })).card).toBeUndefined();
      expect(readCard(folder, id)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("is shown only while the question it was named for is open", async () => {
    const { folder, id } = await project();
    const ticket = await addStep(folder, id, "3/5", "訓練中", { card: CARD });
    expect(shownCard(ticket)).toEqual(ticket.card);
    expect(shownCard(await answerQuestion(folder, id, { q: 1, text: "約兩小時。" }))).toBeNull();
    expect(shownCard({ ...ticket, card: undefined })).toBeNull();
  });

  it("must be a file inside the project folder: no .., no absolute path outside, no folder link out of it", async () => {
    const { folder, id } = await project();
    const outside = tempDir("ticket-card-outside");
    writeFileSync(join(outside, "x.html"), HTML);
    const refused = [
      [relative(folder, join(outside, "x.html")), "inside the project folder"],
      [join(outside, "x.html"), "inside the project folder"],
      ["../x.html", "inside the project folder"],
      ["missing/x.html", "is not there"],
      ["", "--card takes the path"],
      ["a\u0007.html", "--card takes the path"],
    ] as const;
    symlinkSync(outside, join(folder, "linked"));
    for (const [path, message] of [...refused, ["linked/x.html", "inside the project folder"] as const]) {
      await expect(addStep(folder, id, "3/5", "n", { card: path }), path).rejects.toThrow(message);
    }
    expect(listTickets(folder)[0]!.card).toBeUndefined();
    // A path through a link that stays inside is stored as the real place.
    mkdirSync(join(folder, "cards"));
    writeFileSync(join(folder, "cards/p.html"), HTML);
    symlinkSync(join(folder, "cards"), join(folder, "alias"));
    expect((await addStep(folder, id, "3/5", "n", { card: "alias/p.html" })).card!.path).toBe("cards/p.html");
  });

  it("is refused when ticket.json was edited by hand to a path out of the project, absolute or with a control character", async () => {
    const { folder, id } = await project();
    await addStep(folder, id, "3/5", "n", { card: CARD });
    const file = join(folder, ".bot/tickets", id, "ticket.json"), good = readFileSync(file, "utf8");
    const edited = (path: string) => good.replace(JSON.stringify(CARD), JSON.stringify(path));
    expect(edited("x")).not.toBe(good);
    for (const path of ["../x.html", "/etc/x.html", "a\u0007.html", "./x.html", "a//x.html", ""]) {
      writeFileSync(file, edited(path));
      expect(() => listTickets(folder), JSON.stringify(path)).toThrow();
    }
    writeFileSync(file, edited("cards/p.html"));
    expect(listTickets(folder)[0]!.card!.path).toBe("cards/p.html");
  });

  it("is a regular file of at most LIVE_CARD_LIMIT, never a link itself or a FIFO (refused without blocking)", async () => {
    // The cap is the frame's: a card JSON-escaped must fit a 256 KiB frame (written out, not read from the constant).
    expect(LIVE_CARD_LIMIT).toBe(128 * 1024);
    const { folder, id } = await project();
    const big = join(folder, ".bot/tickets", id, "big.html");
    writeFileSync(big, "x".repeat(LIVE_CARD_LIMIT));
    expect((await addStep(folder, id, "3/5", "n", { card: relative(folder, big) })).card!.path).toBe(`.bot/tickets/${id}/big.html`);
    writeFileSync(big, "x".repeat(LIVE_CARD_LIMIT + 1));
    await expect(addStep(folder, id, "3/5", "n", { card: relative(folder, big) })).rejects.toThrow("size limit");
    expect(() => readCard(folder, id)).toThrow("size limit");
    symlinkSync(join(folder, CARD), join(folder, "link.html"));
    await expect(addStep(folder, id, "3/5", "n", { card: "link.html" })).rejects.toThrow();
    mkdirSync(join(folder, "dir.html"));
    await expect(addStep(folder, id, "3/5", "n", { card: "dir.html" })).rejects.toThrow();
    execFileSync("mkfifo", [join(folder, "fifo.html")]);
    // Through the CLI in a child with a timeout: an open that blocked on the FIFO would hang this test's own process.
    const cli = join(desktop, "out", "builtin-plugins", "botling.tickets", "bin", "ticket.mjs");
    await expect(promisify(execFile)(process.execPath, [cli, "--project", folder, "step", id, "3/5", "n", "--card", "fifo.html"], { timeout: 3000 }))
      .rejects.toThrow("not a regular file");
  });

  it("is checked again when read: a file swapped for a link, or its folder swapped for a link out, is refused", async () => {
    const { folder, id } = await project();
    mkdirSync(join(folder, "cards"));
    writeFileSync(join(folder, "cards/p.html"), HTML);
    await addStep(folder, id, "3/5", "n", { card: "cards/p.html" });
    expect(readCard(folder, id)!.html).toBe(HTML);
    const outside = tempDir("ticket-card-swap");
    writeFileSync(join(outside, "p.html"), "<p>secret</p>");
    rmSync(join(folder, "cards/p.html"));
    symlinkSync(join(outside, "p.html"), join(folder, "cards/p.html"));
    expect(() => readCard(folder, id)).toThrow();
    rmSync(join(folder, "cards"), { recursive: true });
    symlinkSync(outside, join(folder, "cards"));
    // Its folder is checked before the open: the file outside is never opened.
    const opened = vi.spyOn(fs, "openSync");
    expect(() => readCard(folder, id)).toThrow("outside the project folder");
    expect(opened.mock.calls.map(([file]) => String(file))).not.toContain(join(folder, "cards/p.html"));
    opened.mockRestore();
    rmSync(join(folder, "cards"));
    expect(() => readCard(folder, id)).toThrow("not there");
  });
});

describe("the tab's program part: card and live", () => {
  async function host() {
    const { folder, id } = await project();
    const exposed = new Map<string, (input: unknown) => Promise<unknown>>();
    const watched: unknown[][] = [];
    const api = {
      subscriptions: [] as unknown[],
      plugin: { dir: "/plugin" },
      bots: { list: async () => [{ id: "bot", role: "manager" }], folder: async () => folder },
      ui: { expose: (name: string, fn: (input: unknown) => Promise<unknown>) => { exposed.set(name, fn); return () => {}; } },
      live: {
        watch: async (bot: string, view: string, sources: string[]) => {
          watched.push(sources);
          return sources.map((source): LiveReading => ({ source, status: "ok", progress: null, error: null, readAt: 1, approval: null, tail: ["a", source] }));
        },
        unwatch: async () => {},
      },
      tickets: { workerCapacity: async () => null, deliver: async () => "sent" },
    };
    activate(api as never);
    return { folder, id, call: (name: string, input: object) => exposed.get(name)!({ botId: "bot", ...input }), watched };
  }

  it("card answers the open question's card, null without one or once answered, and throws for a file gone bad", async () => {
    const { folder, id, call } = await host();
    expect(await call("card", { id })).toBeNull();
    await addStep(folder, id, "3/5", "n", { card: CARD });
    expect(await call("card", { id })).toMatchObject({ path: CARD, html: HTML });
    writeFileSync(join(folder, CARD), "x".repeat(LIVE_CARD_LIMIT + 1));
    await expect(call("card", { id })).rejects.toThrow("size limit");
    await answerQuestion(folder, id, { q: 1, text: "好了。" });
    expect(await call("card", { id })).toBeNull();
  });

  it("live gives a source's tail once per answer, to a ticket with a card first", async () => {
    const { folder, id, call, watched } = await host();
    const other = await createTicket(folder, { requestId: randomUUID(), text: "另一張", type: "想測的想法", parentId: null });
    await addStep(folder, id, "3/5", "n", { watch: LOG });
    await addStep(folder, other.id, "1/5", "n", { watch: LOG });
    const plain = await call("live", { view: "v1", ids: [id, other.id] }) as Record<string, LiveReading[]>;
    expect(watched.at(-1)).toEqual([LOG]);
    expect(plain[id]![0]!.tail).toEqual(["a", LOG]);
    expect(plain[other.id]![0]).not.toHaveProperty("tail");
    expect(plain[other.id]![0]).toMatchObject({ source: LOG, status: "ok" });
    await addStep(folder, other.id, "1/5", "n", { card: CARD });
    const carded = await call("live", { view: "v1", ids: [id, other.id] }) as Record<string, LiveReading[]>;
    expect(carded[other.id]![0]!.tail).toEqual(["a", LOG]);
    expect(carded[id]![0]).not.toHaveProperty("tail");
  });

  it("live gives each of a ticket's sources in its --watch order, a shared one's tail once, and at most LIVE_VIEW_SOURCES in all", async () => {
    const { folder, id, call, watched } = await host();
    const other = await createTicket(folder, { requestId: randomUUID(), text: "另一張", type: "想測的想法", parentId: null });
    await addStep(folder, id, "3/5", "n", { watch: ["runs/ocr-v2/train.log", LOG] });
    await addStep(folder, other.id, "1/5", "n", { watch: LOG });
    const both = await call("live", { view: "v1", ids: [id, other.id] }) as Record<string, LiveReading[]>;
    expect(watched.at(-1)).toEqual(["runs/ocr-v2/train.log", LOG]);
    expect(both[id]!.map(reading => [reading.source, reading.tail])).toEqual([["runs/ocr-v2/train.log", ["a", "runs/ocr-v2/train.log"]], [LOG, ["a", LOG]]]);
    expect(both[other.id]!.map(reading => reading.source)).toEqual([LOG]);
    expect(both[other.id]![0]).not.toHaveProperty("tail");
    // Two tickets of LIVE_VIEW_SOURCES sources each: the view watches the first LIVE_VIEW_SOURCES (the core refuses more).
    const many = (prefix: string) => Array.from({ length: LIVE_VIEW_SOURCES }, (_, i) => `${prefix}/${i}.log`);
    await addStep(folder, id, "3/5", "n", { watch: { clear: true, add: many("a") } });
    await addStep(folder, other.id, "1/5", "n", { watch: { clear: true, add: many("b") } });
    const capped = await call("live", { view: "v1", ids: [id, other.id] }) as Record<string, LiveReading[]>;
    expect(watched.at(-1)).toEqual(many("a"));
    expect(capped[id]).toHaveLength(LIVE_VIEW_SOURCES);
    expect(capped).not.toHaveProperty(other.id);
  });
});

describe("the core's tail lines", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function service(text: () => string) {
    return new LiveSources({ approval: () => ({ folder: "/p", approved: true }), folder: () => "/p", read: async () => text() });
  }
  const bytes = (lines: readonly string[]) => Buffer.byteLength(JSON.stringify(lines));

  it("are the last read's lines, cleaned, on every reading; empty before a read", async () => {
    const live = service(() => "\u001b[32mstep 1/4\u001b[0m\u0007\tok\r\n12%|██ | 3/25\r25%|███ | 6/25\n{\"cer\": 0.2}\n");
    expect(live.watch("p", "v", "bot", [LOG, "b.log"]).map(reading => reading.tail)).toEqual([[], []]);
    await vi.advanceTimersByTimeAsync(0);
    const [a, b] = live.watch("p", "v", "bot", [LOG, "b.log"]);
    expect(a!.tail).toEqual(["step 1/4\tok", "12%|██ | 3/25", "25%|███ | 6/25", "{\"cer\": 0.2}"]);
    expect(b!.tail).toEqual(a!.tail);
    expect(live.watch("p", "v", "bot", ["ssh:-bad:/x"])[0]!.tail).toEqual([]);
    live.dispose();
  });

  it("share LIVE_TAILS_BYTES evenly: one source gets its whole read, twenty the newest lines that fit", async () => {
    const line = (i: number) => `page ${String(i).padStart(5, "0")} cer=0.${"1".repeat(40)}`;
    const text = Array.from({ length: 1200 }, (_, i) => line(i)).join("\n") + "\n";
    const live = service(() => text);
    const sources = Array.from({ length: LIVE_VIEW_SOURCES }, (_, i) => `${i}.log`);
    live.watch("p", "v", "bot", sources);
    await vi.advanceTimersByTimeAsync(0);
    const one = live.watch("p", "v", "bot", [sources[0]!])[0]!.tail!;
    expect(one).toHaveLength(1200);
    const many = live.watch("p", "v", "bot", sources).map(reading => reading.tail!);
    const share = Math.floor(LIVE_TAILS_BYTES / LIVE_VIEW_SOURCES);
    for (const tail of many) {
      expect(bytes(tail)).toBeLessThanOrEqual(share);
      expect(bytes([line(1200 - tail.length - 1), ...tail])).toBeGreaterThan(share);
      expect(tail.at(-1)).toBe(line(1199));
    }
    live.dispose();
  });

  it("fitLines keeps the newest lines whose JSON fits, counting escapes and multibyte text", () => {
    expect(fitLines(["a", "b", "c"], bytes(["b", "c"]))).toEqual(["b", "c"]);
    expect(fitLines(["a", "b", "c"], bytes(["b", "c"]) - 1)).toEqual(["c"]);
    expect(fitLines(["\"\"", "€€"], bytes(["€€"]))).toEqual(["€€"]);
    expect(fitLines(["x".repeat(10)], 5)).toEqual([]);
    expect(tailLines("a\r\nb\rc\n\nd")).toEqual(["a", "b", "c", "", "d"]);
    const bad = tailLines(Buffer.alloc(LIVE_TAIL_BYTES, 0xff).toString("utf8"));
    expect(bytes(fitLines(bad, LIVE_TAILS_BYTES))).toBeLessThanOrEqual(LIVE_TAILS_BYTES);
  });

  it("the handler's largest answer fits a frame", () => {
    const handler = TABLE_HANDLERS["live.watch"];
    // Twenty readings at their longest (source, two lines, detail, error) and tails that fill LIVE_TAILS_BYTES.
    const share = Math.floor(LIVE_TAILS_BYTES / LIVE_VIEW_SOURCES);
    const quotes = fitLines(Array.from({ length: 2000 }, () => "\"".repeat(30)), share);
    const reading = (index: number): LiveReading => ({
      source: `ssh:h:/${String(index).padStart(1017, "x")}`, status: "error",
      progress: { kind: "tqdm", current: 1e12, total: 1e12, percent: 100, detail: "€".repeat(120), lines: ["€".repeat(200), "€".repeat(200)] },
      error: "€".repeat(300), readAt: Date.now(), approval: { host: "h".repeat(255), command: "c".repeat(200), folder: "/".repeat(1024) },
      tail: quotes,
    });
    const answer = Array.from({ length: LIVE_VIEW_SOURCES }, (_, index) => reading(index));
    expect(handler.result.safeParse(answer).success).toBe(true);
    // A tail line or a tail longer than a read is refused: the plugin's answer stays bounded whatever the core sends.
    const one = { ...reading(0), tail: ["a"] };
    expect(handler.result.safeParse([one]).success).toBe(true);
    expect(handler.result.safeParse([{ ...one, tail: ["x".repeat(LIVE_TAIL_BYTES + 1)] }]).success).toBe(false);
    expect(handler.result.safeParse([{ ...one, tail: Array.from({ length: LIVE_TAIL_BYTES + 1 }, () => "") }]).success).toBe(false);
    const frame = JSON.stringify({ id: "r".repeat(64), result: { result: answer } });
    expect(Buffer.byteLength(frame)).toBeLessThan(FRAME_LIMIT - 4096);
  });
});
