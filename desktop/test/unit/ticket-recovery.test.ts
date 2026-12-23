// Ticket mode: a reorganisation or its undo cut off at any step, by a crash (every later write fails) or by one failed
// write, ends as if it had happened or not happened, on the next thing done to the tickets; so does a cut-off recovery.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fileReply, reorganise, undoReorganise, type TicketOp } from "../../plugin-sdk/tickets/chat";
import { tempDir } from "../helpers";

/** Fails the `at`-th write under .bot/tickets/; `once`: only that one, else every one after it too, as after a crash. */
const fail = vi.hoisted(() => ({ at: 0, count: 0, once: false, dead: false }));
vi.mock("node:fs", async original => {
  const real = await original<Record<string, unknown>>();
  const guarded = (name: string) => (...args: unknown[]) => {
    if (String(args[0]).includes("/.bot/tickets/")) {
      fail.count++;
      if (fail.dead || fail.count === fail.at) { fail.dead = !fail.once; throw new Error("cut off"); }
    }
    return (real[name] as (...all: unknown[]) => unknown)(...args);
  };
  const made = {
    ...real, renameSync: guarded("renameSync"), unlinkSync: guarded("unlinkSync"), mkdirSync: guarded("mkdirSync"),
    // What is on disk is read back from the cache here; syncing only makes a thousand runs slow.
    fsyncSync: () => {},
  };
  return { ...made, default: made };
});

const arm = (at: number, once = false) => Object.assign(fail, { at, once, count: 0, dead: false });
const disarm = () => arm(0);

const SCENARIOS: Record<string, TicketOp[]> = {
  "a swap": [{ op: "renumber", map: { "T-01": "T-02", "T-02": "T-01" } }],
  "merge, create, move, remove and renumber": [
    { op: "merge", from: ["T-01"], into: "T-03" }, { op: "create", ref: "n", title: "split" }, { op: "move", messages: ["r3"], to: "n" },
    { op: "remove", id: "T-04" }, { op: "renumber", map: { "T-02": "T-07", n: "T-02" } },
  ],
};

/** Four tickets, each with a file of its own that must travel with it. */
async function four() {
  const folder = tempDir("ticket-recovery");
  for (let n = 1; n <= 4; n++) {
    await fileReply(folder, { bot: "b", reply: `r${n}`, words: `T${n}`, tag: { id: "new", title: `title${n}` } });
    const data = join(folder, ".bot", "tickets", `T-0${n}`, "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "mark"), `m${n}`);
  }
  return folder;
}

function state(folder: string) {
  const base = join(folder, ".bot", "tickets");
  return (readdirSync(base, { recursive: true, encoding: "utf8" })).filter(name => name.endsWith("ticket.json") && !name.startsWith(".history")).sort().map(name => {
    const dir = join(base, name, ".."), ticket = JSON.parse(readFileSync(join(base, name), "utf8")).ticket;
    const chat = existsSync(join(dir, "chat.json")) ? JSON.parse(readFileSync(join(dir, "chat.json"), "utf8")) : null;
    const mark = existsSync(join(dir, "data", "mark")) ? readFileSync(join(dir, "data", "mark"), "utf8") : "-";
    return `${name} ${ticket.id} ${ticket.title?.text} ${ticket.parentId} ${mark} ${chat?.messages.map((row: { reply: string }) => row.reply).join("+")}`;
  });
}

/** The next thing done to the tickets; files nothing. */
const next = (folder: string) => fileReply(folder, { bot: "b", words: "x" });
const quietly = (work: Promise<unknown>) => work.then(() => {}, () => {});

/** A fresh copy of `from` per run, removed once it was looked at. */
async function copy(from: string, run: (folder: string) => Promise<void>) {
  const folder = tempDir("ticket-recovery-run");
  cpSync(from, folder, { recursive: true });
  try { await run(folder); }
  finally { disarm(); rmSync(folder, { recursive: true, force: true }); }
}

async function prepare(ops: TicketOp[]) {
  const before = await four(), after = tempDir("ticket-recovery-after");
  cpSync(before, after, { recursive: true });
  arm(0);
  await reorganise(after, ops);
  const applySteps = fail.count;
  let undoSteps = 0;
  await copy(after, async folder => {
    arm(0);
    await undoReorganise(folder);
    undoSteps = fail.count;
    expect(state(folder)).toEqual(state(before));
  });
  return { before, after, applySteps, undoSteps, was: state(before), became: state(after) };
}

describe.each(Object.entries(SCENARIOS))("%s cut off", (_name, ops) => {
  it("while applied: all or nothing", { timeout: 300_000 }, async () => {
    const { before, applySteps, was, became } = await prepare(ops);
    for (let k = 1; k <= applySteps; k++) {
      for (const once of [false, true]) {
        await copy(before, async folder => {
          arm(k, once);
          await quietly(reorganise(folder, ops));
          disarm();
          await next(folder);
          expect([was, became], `step ${k}, once ${once}`).toContainEqual(state(folder));
        });
      }
    }
  });

  it("while applied and again while recovering: all or nothing", { timeout: 300_000 }, async () => {
    const { before, applySteps, was, became } = await prepare(ops);
    for (let k = 1; k <= applySteps; k++) {
      for (let j = 1, hit = true; hit; j++) {
        await copy(before, async folder => {
          arm(k);
          await quietly(reorganise(folder, ops));
          arm(j, j % 2 === 0);
          await quietly(next(folder));
          hit = fail.count >= j;
          disarm();
          await next(folder);
          expect([was, became], `step ${k}, recovery step ${j}`).toContainEqual(state(folder));
        });
      }
    }
  });

  it("while undone, and again while that is finished: all or nothing", { timeout: 300_000 }, async () => {
    const { after, undoSteps, was, became } = await prepare(ops);
    for (let k = 1; k <= undoSteps; k++) {
      for (let j = 0, hit = true; hit; j++) {
        await copy(after, async folder => {
          arm(k, j === 0);
          await quietly(undoReorganise(folder));
          arm(j, j % 2 === 0);
          await quietly(next(folder));
          hit = j === 0 || fail.count >= j;
          disarm();
          await next(folder);
          expect([was, became], `undo step ${k}, recovery step ${j}`).toContainEqual(state(folder));
          // Undone already, or never started: asked again it ends at what was before.
          await quietly(undoReorganise(folder));
          expect(state(folder), `undo step ${k}, recovery step ${j}, asked again`).toEqual(was);
        });
      }
    }
  });
});

describe("a cut-off undo", () => {
  const ticketsAfterTwo = async () => {
    const folder = await four();
    await reorganise(folder, [{ op: "renumber", map: { "T-01": "T-11" } }]);
    const one = state(folder);
    await reorganise(folder, [{ op: "renumber", map: { "T-02": "T-12" } }]);
    return { folder, one };
  };
  /** A copy of `from` whose undo was cut off with the folder of `number` gone and the old one not yet back. */
  const cut = async (from: string, number: string, old: string) => {
    for (let k = 1; k < 100; k++) {
      const folder = tempDir("ticket-recovery-cut");
      cpSync(from, folder, { recursive: true });
      arm(k);
      await quietly(undoReorganise(folder));
      disarm();
      if (![number, old].some(id => existsSync(join(folder, ".bot", "tickets", id, "ticket.json")))) return folder;
    }
    throw new Error("no step leaves the undo half way");
  };

  it("is finished by asking again, without starting on the one before", async () => {
    const { folder, one } = await ticketsAfterTwo();
    const half = await cut(folder, "T-12", "T-02");
    expect((await undoReorganise(half)).undone).toBe(2);
    expect(state(half)).toEqual(one);
  });

  it("is found behind newer ones that are undone", async () => {
    const { folder } = await ticketsAfterTwo();
    await undoReorganise(folder);
    const half = await cut(folder, "T-11", "T-01");
    await next(half);
    expect(state(half).map(line => line.split(" ")[1])).toEqual(["T-01", "T-02", "T-03", "T-04"]);
  });
});
