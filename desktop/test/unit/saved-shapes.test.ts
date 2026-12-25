// What is read back from disk or off an engine's stream: which shapes are taken, refused or defaulted.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelDiscoveryService } from "../../src/core/agent/model-discovery";
import { parseLine } from "../../src/core/agent/stream";
import { PendingTags } from "../../src/core/plugins/pending-tags";
import { fromSwiftDate } from "../../src/core/store/records";
import { waitView, type SubagentRecord } from "../../src/core/subagents";
import { readWorkerWait } from "../../src/core/worker-core/wait";
import type { ModelDiscovery } from "../../src/contract/model-discovery";
import { tempDir } from "../helpers";

describe("a held reply tag read back", () => {
  const bot = { id: "B1", name: "Site", role: "bot", awake: true, extra: 1 };
  const entry = { bot, tag: "t", attributes: { a: "x", b: 2 }, body: "w", at: 9e15, newer: true };
  const read = (value: unknown) => {
    const file = join(tempDir("saved-tags"), "held.json");
    writeFileSync(file, JSON.stringify({ alpha: [value] }));
    return new PendingTags(file, () => 9e15).take("alpha");
  };

  it("keeps the bot as saved, only string attributes, and no unknown field of the entry", () => {
    expect(read(entry)).toStrictEqual([{ bot, tag: "t", attributes: { a: "x" }, body: "w", at: 9e15 }]);
    expect(read({ ...entry, attributes: [1] })[0]!.attributes).toEqual({});
  });

  it.each([
    ["not an object", [entry]], ["no bot", { ...entry, bot: undefined }], ["a bot list", { ...entry, bot: [] }],
    ["a numeric bot id", { ...entry, bot: { id: 1 } }], ["no tag", { ...entry, tag: undefined }], ["a numeric tag", { ...entry, tag: 1 }], ["a numeric body", { ...entry, body: 1 }],
  ])("drops one with %s", (_name, value) => expect(read(value)).toEqual([]));

  it("reads a missing or odd time as 0, which is past keeping", () => {
    expect(read({ ...entry, at: "now" })).toEqual([]);
    expect(read({ ...entry, at: undefined })).toEqual([]);
  });
});

describe("a saved worker wait", () => {
  const saved = { routine: "r", label: "l", until: 5 };

  it("defaults the run and leaves out an empty or odd handover and unknown fields", () => {
    expect(readWorkerWait({ ...saved, run: "2", handover: "", newer: 1 })).toStrictEqual({ ...saved, run: 0 });
    expect(readWorkerWait({ ...saved, label: "", run: 3, handover: 4 })).toStrictEqual({ ...saved, label: "", run: 3 });
    expect(readWorkerWait({ ...saved, run: Infinity, handover: "h" })).toStrictEqual({ ...saved, run: Infinity, handover: "h" });
  });

  it.each<[string, unknown]>([
    ["nothing", null], ["a list", [saved]], ["an empty routine", { ...saved, routine: "" }], ["a numeric label", { ...saved, label: 1 }],
    ["an endless deadline", { ...saved, until: Infinity }], ["a text deadline", { ...saved, until: "5" }],
  ])("refuses %s", (_name, value) => expect(readWorkerWait(value)).toBeUndefined());

  it("shows on an idle row only with a text label, its last check only when a number", () => {
    const row = (wait: object, status = "done") => waitView({ status, wait } as SubagentRecord).wait;
    expect(row({ ...saved, lastCheck: 7 })).toEqual({ label: "l", until: fromSwiftDate(5), lastCheck: fromSwiftDate(7) });
    expect(row({ ...saved, lastCheck: "7" })).toEqual({ label: "l", until: fromSwiftDate(5), lastCheck: null });
    expect(row({ ...saved, label: 1 })).toBeUndefined();
    expect(row(saved, "running")).toBeUndefined();
  });
});

describe("shell task frames", () => {
  const frame = (extra: object) => parseLine(JSON.stringify({ type: "system", ...extra }));
  const started = { subtype: "task_started", task_type: "local_bash", is_backgrounded: false, tool_use_id: "u", task_id: "k", description: "d" };

  it("starts a shell only with a text call id and task id", () => {
    expect(frame(started)).toEqual([{ kind: "shellStarted", id: "u", taskId: "k", description: "d" }]);
    expect(frame({ ...started, task_id: 1 })).toEqual([]);
    expect(frame({ ...started, tool_use_id: undefined })).toEqual([]);
    expect(frame({ ...started, tool_use_id: 1 })).toEqual([]);
  });

  it("reports a move only for a text task id", () => {
    const moved = { subtype: "task_updated", task_id: "k", patch: { is_backgrounded: true } };
    expect(frame(moved)).toEqual([{ kind: "shellMoved", taskId: "k" }]);
    expect(frame({ ...moved, task_id: 1 })).toEqual([]);
    expect(frame({ ...moved, patch: {} })).toEqual([]);
  });
});

describe("a kept model list", () => {
  it("drops each model that is not whole and each field it does not know", async () => {
    const file = join(tempDir("saved-models"), "model-lists.json");
    const good = { id: "m", name: "M", isDefault: false, efforts: ["low"] };
    const models = [{ ...good, newer: 1 }, { ...good, id: "n", efforts: null }, { ...good, name: 1 }, { ...good, isDefault: "no" },
      { ...good, efforts: [1] }, { ...good, efforts: undefined }, { ...good, id: "-bad" }, null];
    const result = { status: "ready", source: "s", message: "", models };
    writeFileSync(file, JSON.stringify({ lists: [null, { key: 1, stamp: "", result }, { key: "codex:/x", stamp: "", result },
      // A key that is not text is not one, even where it would read like the entry above.
      { key: ["codex:/x"], stamp: "", result: { ...result, models: [{ ...good, id: "other" }] } }] }));
    const query = async (): Promise<ModelDiscovery> => ({ status: "error", models: [], source: "s", message: "no" });
    const list = await modelDiscoveryService(query, { file })("codex", "/x");
    expect(list).toStrictEqual({ status: "ready", models: [good, { ...good, id: "n", efforts: null }], source: "s", message: "" });
  });
});
