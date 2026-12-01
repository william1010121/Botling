import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { retirePipelines } from "../../src/core/server/retired-pipelines";
import type { ChatRecord } from "../../src/core/store/records";

const hook = vi.hoisted(() => ({ afterRemove: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      fs.rmSync(...args);
      hook.afterRemove?.(String(args[0]));
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  hook.afterRemove = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const RUN = "1b7e283e-45ec-472e-ad57-ed926c957e01";
const entry = (id = RUN) => ({ owner: "owner", run: { id, state: "running" } });

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "retired-pipelines-"));
  roots.push(dataDir);
  const file = join(dataDir, "pipelines.json");
  const workers = join(dataDir, "pipeline-workers");
  const lines: ChatRecord[] = [];
  const bots = new Map([["owner", {
    readOnly: false,
    lines: () => lines,
    appNotice: (text: string, _a?: unknown, _b?: unknown, extra?: { moveNotice?: string }) => {
      lines.push({ id: RUN, role: "notice", date: 0, text, moveNotice: extra?.moveNotice });
      return RUN;
    },
  }]]);
  const ledger = (entries = [entry()]) => writeFileSync(file, JSON.stringify({ version: 1, entries }));
  const retire = () => retirePipelines(dataDir, bots);
  return { file, workers, lines, bot: bots.get("owner")!, ledger, retire };
}

it("deduplicates differently-cased run IDs and removes a ledger with no worker directory", () => {
  const h = fixture();
  h.ledger([entry(), entry(RUN.toUpperCase())]);
  h.retire();
  expect(h.lines.map(line => line.moveNotice)).toEqual([`retired-pipeline:${RUN}`]);
  expect(existsSync(h.file)).toBe(false);
  expect(existsSync(h.workers)).toBe(false);
});

it("leaves the worker directory intact when the ledger changes while saving notices", () => {
  const h = fixture();
  mkdirSync(h.workers);
  h.ledger();
  const notice = h.bot.appNotice;
  vi.spyOn(h.bot, "appNotice").mockImplementation((...args) => {
    const id = notice(...args);
    appendFileSync(h.file, " ");
    return id;
  });
  expect(h.retire).toThrow(/ledger changed/);
  expect(existsSync(h.file)).toBe(true);
  expect(existsSync(h.workers)).toBe(true);
});

it("keeps a replacement ledger installed after deleting the workers", () => {
  const h = fixture();
  mkdirSync(h.workers);
  h.ledger();
  hook.afterRemove = path => {
    if (path === h.workers) h.ledger([entry(), entry("09c0349d-6169-428f-8265-2fc2badd5ec0")]);
  };
  expect(h.retire).toThrow(/ledger changed/);
  expect(existsSync(h.file)).toBe(true);
  expect(existsSync(h.workers)).toBe(false);
});
