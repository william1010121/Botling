// Read-only historical replay of `workerCards` persisted in earlier chat.json records (`worker-cards.ts`).
// No new worker cards are created or started; existing records still project cleanly for ChatFrame replay.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CARD_SHOWS_MAX,
  CARD_WAIT_MAX_MS,
  cardScriptCommand,
  cardWaiting,
  readCards,
  splitCardWarning,
  type WorkerCardRecord,
} from "../../src/core/worker-cards";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "botling-worker-cards-replay-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

describe("worker-cards read-only historical replay", () => {
  it("reads valid historical WorkerCardRecord entries and filters malformed inputs", () => {
    const raw: unknown[] = [
      null,
      42,
      { id: "", title: "missing id", prompt: "p", status: "done", run: 1 },
      { id: "not-a-uuid", title: "bad id", prompt: "p", status: "done", run: 1 },
      { id: UUID_1, title: "bad status", prompt: "p", status: "bogus", run: 1 },
      {
        id: UUID_2,
        title: "Metrics",
        prompt: "show metrics",
        status: "done",
        run: 2,
        taskId: "t-1",
        at: 10,
        text: "All green.",
        model: "haiku",
        shows: [
          { name: "inline-chart", data: '{"kind":"bars"}', at: 4, command: "python3 .bot/card-scripts/m.py", refresh: 30 },
          { name: 123, data: "{}" },
        ],
        wants: { kind: "usage", name: "inline-chart", request: "add labels" },
        asked: true,
        askedAt: 1000,
      },
    ];
    const cards = readCards(raw);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toEqual({
      id: UUID_2,
      title: "Metrics",
      prompt: "show metrics",
      status: "done",
      run: 2,
      taskId: "t-1",
      at: 10,
      text: "All green.",
      model: "haiku",
      shows: [
        { name: "inline-chart", data: '{"kind":"bars"}', at: 4, command: "python3 .bot/card-scripts/m.py", refresh: 30 },
      ],
      wants: { kind: "usage", name: "inline-chart", request: "add labels" },
      asked: true,
      askedAt: 1000,
    });
    expect(readCards("not-an-array")).toEqual([]);
  });

  it("caps historical shows at CARD_SHOWS_MAX", () => {
    const shows = Array.from({ length: CARD_SHOWS_MAX + 3 }, (_, i) => ({ name: "status", data: `{"i":${i}}` }));
    const [card] = readCards([{ id: UUID_1, title: "Many", prompt: "show all", status: "done", run: 1, shows }]);
    expect(card!.shows).toHaveLength(CARD_SHOWS_MAX);
  });

  it("splits legacy warning banner from text and reports historical waiting state", () => {
    const legacy: WorkerCardRecord = {
      id: UUID_1,
      title: "T",
      prompt: "p",
      status: "done",
      run: 1,
      rejected: "Command not allowed",
      text: "Summary.\n\n⚠ Command not allowed",
    };
    expect(splitCardWarning(legacy)).toEqual({ words: "Summary.", warning: "⚠ Command not allowed" });
    expect(splitCardWarning({ text: "Plain.\n\n⚠ Not a warning" })).toEqual({ words: "Plain.\n\n⚠ Not a warning" });

    const waitingCard: WorkerCardRecord = {
      id: UUID_2,
      title: "T",
      prompt: "p",
      status: "done",
      run: 1,
      wants: { kind: "usage", name: "chart", request: "add legend" },
      asked: true,
      askedAt: 1000,
    };
    expect(cardWaiting(waitingCard, 2000)).toBe("component");
    expect(cardWaiting(waitingCard, 1000 + CARD_WAIT_MAX_MS + 1)).toBe("late");
    expect(cardWaiting({ ...waitingCard, asked: false }, 2000)).toBeUndefined();
  });

  it("allows only safe .bot/card-scripts/ commands and blocks traversal / symlinks / chaining", () => {
    const folder = tempDir();
    const scriptsDir = join(folder, ".bot", "card-scripts");
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(join(scriptsDir, "metrics.py"), "print('{}')");
    const outside = join(folder, "outside.py");
    writeFileSync(outside, "print('bad')");
    symlinkSync(outside, join(scriptsDir, "escape.py"));

    expect(cardScriptCommand("python3 .bot/card-scripts/metrics.py", { scriptsDir, folder }))
      .toBe("python3 .bot/card-scripts/metrics.py");
    expect(cardScriptCommand("python3 .bot/card-scripts/escape.py", { scriptsDir, folder })).toBeNull();
    expect(cardScriptCommand("python3 ../outside.py", { scriptsDir, folder })).toBeNull();
    expect(cardScriptCommand("python3 .bot/card-scripts/metrics.py; rm -rf /", { scriptsDir, folder })).toBeNull();
    expect(cardScriptCommand("curl https://example.com", { scriptsDir, folder })).toBeNull();
  });
});
