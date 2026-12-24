// server.db keeps the `bot.updated` entries older builds wrote, and a batch with one refused entry is not sent at all: the
// window then never gets its bots (2026-12-24, the ticket views without `report` / `filed`). A field of a later build is
// skipped and kept (CS-25).
import { describe, expect, it } from "vitest";
import { TicketsView } from "../../src/contract/tickets";
import { encodeFrame, type Message } from "../../src/protocol";

const BOT = "6A0B0000-0000-4000-8000-000000000002";
const part = { id: "T-02", title: "Colours", conclusion: null, replies: ["r2"] };
const item = { id: "T-01", title: "Dark mode", state: "open", conclusion: null, parent: null, replies: ["r1"], open: [] };
const older = { items: [{ ...item, parts: [part] }], target: "T-01", picked: false };
const newer = {
  items: [{ ...item, parts: [{ ...part, report: null }], report: "file:///w/report.md", filed: [{ reply: "r1", made: true }] }],
  target: "T-01", picked: false,
};
const bot = (tickets: unknown) => ({ id: BOT, name: "Site", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: false,
  approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [], tickets });

describe("ticket views of another build", () => {
  it("are read as they were stored, with nothing added", () => {
    expect(TicketsView.parse(older)).toEqual(older);
    expect(TicketsView.parse(newer)).toEqual(newer);
  });

  it("reads a later build's record, and sends it unchanged", () => {
    const later = {
      items: [{ ...item, pin: "p1", parts: [{ ...part, pin: "p2" }], filed: [{ reply: "r1", made: true, pin: "p3" }] }],
      target: "T-01", picked: false, pins: ["p4"],
      running: [{ matter: "m", title: "Run", pin: "p5", rows: [{ id: "x", kind: "run", state: "running", name: "n", pin: "p6" }] }],
    };
    expect(TicketsView.parse(later)).toEqual(later);
    const entry = { stream: "srv:gb47ybbhssdkg57yl2mttyez4d", logId: "logAAAAAAAAA", seq: 1, hash: "b".repeat(64), hlc: { ms: 1, c: 0 }, kind: "bot.updated", body: { bot: bot(later) } };
    const sent = encodeFrame({ t: "batch", stream: entry.stream, logId: entry.logId, from: 1, to: 1, prevHash: "0".repeat(64), more: false, entries: [entry] } as unknown as Message, "server", { local: true });
    expect(sent).toMatchObject({ ok: true });
    if (sent.ok) expect(JSON.parse(sent.text).entries[0].body.bot.tickets).toEqual(later);
  });

  it("go out in one batch with this build's own", () => {
    const entry = (seq: number, tickets: unknown) => ({ stream: "srv:gb47ybbhssdkg57yl2mttyez4d", logId: "logAAAAAAAAA", seq, hash: "b".repeat(64), hlc: { ms: seq, c: 0 }, kind: "bot.updated", body: { bot: bot(tickets) } });
    const batch = { t: "batch", stream: "srv:gb47ybbhssdkg57yl2mttyez4d", logId: "logAAAAAAAAA", from: 1, to: 2, prevHash: "0".repeat(64), more: false,
      entries: [entry(1, older), entry(2, newer)] } as unknown as Message;
    const sent = encodeFrame(batch, "server", { local: true });
    expect(sent).toMatchObject({ ok: true });
    if (sent.ok) expect(JSON.parse(sent.text).entries.map((row: { body: { bot: { tickets: unknown } } }) => row.body.bot.tickets)).toEqual([older, newer]);
  });
});
