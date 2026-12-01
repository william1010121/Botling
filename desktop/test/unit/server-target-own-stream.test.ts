import { afterEach, expect, it, vi } from "vitest";
import type { Command } from "../../src/contract";
import { CmdBody } from "../../src/protocol";
import { findReceipt, readNext } from "../../src/server/slots";
import { legacyReservation } from "../../src/server/slots/legacy-reservations";
import { harness, outcomeOf, type Harness } from "./server-intents-harness";
import { EPOCH_A } from "./server-slots-harness";

const scope = { scope: "local" } as const;
const foreignStream = "srv:some-other-server";
const cases = [
  { type: "plugins.revert", name: "note" },
  { type: "component.revert", name: "status" },
  { type: "plugins.command", id: "note.refresh" },
  { type: "plugins.enable", name: "note", enabled: true },
] satisfies Command[];

let runtime: Harness | undefined;

afterEach(async () => {
  if (!runtime) return;
  runtime.close();
  await runtime.writer.close();
  runtime.db.close();
  runtime = undefined;
});

async function start(): Promise<Harness> {
  const h = await harness();
  runtime = h;
  await h.runtime.idle();
  return h;
}

function bodyOf(h: Harness, cmd: Command, target: string, n = 1, floor = 1): CmdBody {
  return CmdBody.parse({ slot: { origin: "desktop", originEpoch: EPOCH_A, target, n }, cmd, floor, inc: h.inc });
}

it.each(cases)("$type only runs on this server's stream", async (cmd) => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run").mockResolvedValue(undefined);
  const reserve = vi.spyOn(h.runtime.slots, "reserveLegacy");
  const other = bodyOf(h, cmd, foreignStream);
  const result = await h.runtime.receive(other, scope);

  expect(outcomeOf(result)).toMatchObject({ kind: "refused", reason: "invalid" });
  expect(reserve).not.toHaveBeenCalled();
  expect(legacyReservation(h.db, other.slot)).toBeUndefined();
  expect(readNext(h.db, other.slot)).toBe(1);
  expect(findReceipt(h.db, other.slot)).toBeNull();
  expect(run).not.toHaveBeenCalled();

  const own = bodyOf(h, cmd, h.serverStream);
  expect(outcomeOf(await h.runtime.receive(own, scope))).toMatchObject({ kind: "applied" });
  expect(run).toHaveBeenCalledExactlyOnceWith(cmd);
});

it.each(cases)("$type replies to a foreign server command ahead of the queue", async (cmd) => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run");
  const reply = vi.fn();
  const other = bodyOf(h, cmd, foreignStream, 3, 1);
  const result = await h.runtime.receive(other, { ...scope, reply });
  const outcome = { kind: "refused", reason: "invalid" };

  expect(result).toMatchObject({ status: "result", message: { outcome, seq: null } });
  expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: expect.objectContaining(outcome) }));
  expect(readNext(h.db, other.slot)).toBe(1);
  expect(findReceipt(h.db, other.slot)).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

it("refuses a bot command without writing to a foreign server's stream", async () => {
  const h = await start();
  const run = vi.spyOn(h.engine, "run");
  const cmd = { type: "chat.read", botId: "B1" } as const;
  const other = bodyOf(h, cmd, foreignStream);

  expect(await h.runtime.receive(other, scope)).toMatchObject({
    status: "result", message: { outcome: { kind: "refused", reason: "invalid" }, seq: null },
  });
  expect(readNext(h.db, other.slot)).toBe(1);
  expect(findReceipt(h.db, other.slot)).toBeNull();

  const own = bodyOf(h, cmd, h.serverStream);
  expect(outcomeOf(await h.runtime.receive(own, scope))).toMatchObject({ kind: "refused", reason: "invalid" });
  expect(readNext(h.db, own.slot)).toBe(2);
  expect(findReceipt(h.db, own.slot)?.outcome).toMatchObject({ kind: "refused", reason: "invalid" });
  expect(run).not.toHaveBeenCalled();
});

it("refuses a foreign server stream before applying its floor at the slot engine", async () => {
  const h = await start();
  const apply = vi.spyOn(h.runtime.legacy, "apply").mockReturnValue({});
  const other = bodyOf(h, cases[2], foreignStream, 3, 3);
  const result = await h.runtime.slots.receive(other, scope);

  expect(outcomeOf(result)).toMatchObject({ kind: "refused", reason: "invalid" });
  expect(readNext(h.db, other.slot)).toBe(1);
  expect(findReceipt(h.db, other.slot)).toBeNull();
  expect(apply).not.toHaveBeenCalled();
});
