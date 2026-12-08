// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { pilotInput, type PilotInput } from "../../src/contract/pilot";
import { NOTE_PLUGIN } from "../../src/contract/pilot-note";
import { SHIPPED_PROGRAM_GRANTS } from "../../src/main-v3/v5-adapter/plugin-data";
import { PluginPrograms } from "../../src/main-v3/v5-adapter/plugin-programs";
import { noteProgramMethods } from "../../src/main-v3/v5-note/program";
import { desktopNotes } from "../../src/main-v3/v5-note/storage";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

function directory() {
  const path = mkdtempSync(join(tmpdir(), "v5-note-host-"));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function fixture(dataRoot = directory()) {
  const stateDir = directory();
  const notes = desktopNotes({ stateDir, changed: () => {}, bots: () => [] });
  cleanups.push(notes.close);
  const sent: PilotInput[] = [];
  const methods = new Map(noteProgramMethods({
    exists: (id) => id === "one", bots: () => [], asset: async () => null, sendEngine: () => ({}),
    note: async ({ id, method, input }) => ({ ok: true, value: notes.call(id, method, input) }),
    post: async (input) => {
      const decoded = pilotInput.safeParse(input);
      if (!decoded.success) return { ok: false, status: 400 };
      sent.push(decoded.data);
      return { ok: true, value: { id: sent.length } };
    },
  }));
  const programs = new PluginPrograms({
    shipped: join(process.cwd(), "out", "builtin-plugins"), dataRoot,
    script: join(process.cwd(), "out", "host", "host.mjs"), node: { command: process.execPath },
    grants: SHIPPED_PROGRAM_GRANTS, audit: () => {},
  }, {
    active: () => true, serves: (name) => name === NOTE_PLUGIN, hasBot: (id) => id === "one",
    emit: () => {}, changed: () => {}, generation: () => 0,
  }, (_plugin, method) => methods.get(method));
  cleanups.push(() => programs.stop());
  const frame = (method: string, params: object) =>
    programs.call({ type: "plugins.call", name: NOTE_PLUGIN, method, params, from: "frame" }, NOTE_PLUGIN);
  return { programs, frame, sent };
}

it("round-trips a maximum-length Note through the shipped program host", async () => {
  const { frame } = fixture();
  const text = "界".repeat(2_000_000);
  expect(await frame("write", { botId: "one", text })).toMatchObject({
    ok: true, result: { result: { saved: true } },
  });
  const read = await frame("read", { botId: "one" });
  expect(read).toMatchObject({ ok: true });
  const result = read?.ok ? read.result as { result: { text: string } } : undefined;
  expect(result?.result.text === text).toBe(true);
});

const passage = { cell: "abc", label: "Note #abc", kind: "text", scope: "selection" };

it("sends a margin quote cut inside an emoji through the socket input schema", async () => {
  const { frame, sent } = fixture();
  const intact = "a" + "😀".repeat(1999);
  expect(await frame("marginAsk", { botId: "one", rid: "r1", question: "Why?",
    anchor: { ...passage, quote: intact + "😀" },
  })).toMatchObject({ ok: true, result: { result: { thread: { anchor: { quote: intact } } } } });
  expect(sent).toEqual([expect.objectContaining({ text: expect.stringContaining(`> ${intact}\n`) })]);
});

it("stores a waiting margin's answer on adapter restart before anyone opens Note", { repeats: 9 }, async () => {
  const dataRoot = directory();
  const first = fixture(dataRoot);
  expect(await first.frame("marginAsk", { botId: "one", rid: "r1", question: "Why?",
    anchor: { ...passage, quote: "A passage" },
  })).toMatchObject({ ok: true, result: { result: { thread: { id: "c-0001", answering: true } } } });
  await first.programs.stop();

  const restarted = fixture(dataRoot);
  restarted.programs.start();
  restarted.programs.event("turnFinished", { botId: "one", ok: true, reply: "〔回答 c-0001〕\nLate answer" });
  await vi.waitFor(() => {
    const saved = JSON.parse(readFileSync(join(dataRoot, NOTE_PLUGIN, "storage.json"), "utf8"));
    expect(saved).toMatchObject({ "margin:one": { threads: [{ id: "c-0001", turns: [{ a: "Late answer" }] }] } });
  }, { timeout: 5000 });
  expect(await restarted.frame("marginList", { botId: "one" })).toMatchObject({
    ok: true, result: { result: { threads: [{ id: "c-0001", answering: false, turns: [{ a: "Late answer" }] }] } },
  });
});
