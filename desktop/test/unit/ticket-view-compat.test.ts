// server.db keeps the `bot.updated` entries older builds wrote, and a batch with one refused entry is not sent at all: the
// window then never gets its bots (2026-12-24, the ticket views without `report` / `filed`).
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

describe("ticket views of an older build", () => {
  it("are read as they were stored, with nothing added", () => {
    expect(TicketsView.parse(older)).toEqual(older);
    expect(TicketsView.parse(newer)).toEqual(newer);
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
