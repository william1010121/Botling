// B5 wiring (prompt architecture M4 fix round, CS-03): a head that writes only <card> is never taught <show>, in the list it is told (`componentKnowledgeFor`) or in the
// note for a component the user names with / (`ComponentLibrary.mentionNote`). The flag is the bot's own (`Bot.writesCardsOnly`, the test the system prompt uses), and it
// travels from the bot through `Conversations.notes` (the chat's own bot) and the call-in prompt (the called-in bot) and the server's `mentionNote` dependency.
// Each step has a case that fails when the step drops the flag.
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import type { Bot } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { MAINTAINER_ID } from "../../src/core/store/records";
import { tempDir } from "../helpers";
import { writeLibrary } from "../fixtures/components";

const BOTLING = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const FLUX = "6AC64E3A-C7D7-4000-8000-000000000001";
const SHOW_TAUGHT = '<show name="name">JSON</show> draws one';
const CARD_TAUGHT = 'write <card title="…">what to show and where its data is</card>';

function fixture(settings: Record<string, unknown> | ((folders: { caller: string; flux: string }) => Record<string, unknown>)) {
  const dir = tempDir("cards-only-wiring");
  const folders = [tempDir("cards-only-wiring-botling"), tempDir("cards-only-wiring-flux")];
  for (const folder of folders) mkdirSync(join(folder, ".bot"), { recursive: true });
  writeLibrary(dir);
  // The library's helper turns componentsViaCards off; these cases want the app's defaults plus the given settings.
  const resolved = typeof settings === "function" ? settings({ caller: folders[0]!, flux: folders[1]! }) : settings;
  writeFileSync(join(dir, "settings.json"), JSON.stringify(resolved));
  saveProjectRow(dir, { id: BOTLING, name: "botling", folder: folders[0]!, avatar: "triangle" });
  saveProjectRow(dir, { id: FLUX, name: "flux-k8s", folder: folders[1]!, avatar: "cloud" });
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  const bots: Map<string, Bot> = (core as any).bots;
  return {
    core,
    conversations: (core as any).conversations,
    library: (core as any).components.library,
    caller: bots.get(BOTLING)!,
    flux: bots.get(FLUX)!,
    maintainer: bots.get(MAINTAINER_ID)!,
  };
}

const CARDS = { inlineBlockGuidance: "all" };

describe("which heads write only <card>", () => {
  it("a Claude head with app workers and the inline-block guidance does; without the guidance, with native workers, or on another engine it does not", async () => {
    const cases: [Record<string, unknown>, boolean][] = [[CARDS, true], [{}, false], [{ ...CARDS, claudeWorkers: "native" }, false], [{ inlineBlockGuidance: "off" }, false]];
    for (const [settings, expected] of cases) {
      const h = fixture(settings);
      try {
        expect(h.flux.writesCardsOnly(), JSON.stringify(settings)).toBe(expected);
        expect((h.flux as any).cards.writesCardsOnly(), JSON.stringify(settings)).toBe(expected);
      } finally { await h.core.shutdown(); }
    }
    const codex = fixture(CARDS);
    try {
      const cards = (codex.flux as any).cards;
      Object.defineProperty(cards.ctx, "engine", { value: "codex", configurable: true });
      expect(codex.flux.writesCardsOnly()).toBe(false);
    } finally { await codex.core.shutdown(); }
  });

  it("Maintainer never writes only <card>, even with inlineBlockGuidance: 'all' and app workers enabled", async () => {
    const h = fixture(CARDS);
    try {
      expect(h.maintainer.profile.id).toBe(MAINTAINER_ID);
      expect(h.maintainer.engine).toBe("claude");
      expect(h.maintainer.workers.claudeWorkersOn()).toBe(true);
      expect(h.flux.writesCardsOnly()).toBe(true);
      expect(h.maintainer.writesCardsOnly()).toBe(false);
      expect((h.maintainer as any).cards.writesCardsOnly()).toBe(false);
      expect((h.maintainer as any).componentNote() as string).toContain("<show> also takes");
    } finally { await h.core.shutdown(); }
  });

  it("its wake note is told no <show>, and the other head's still is", async () => {
    const cards = fixture(CARDS), plain = fixture({});
    try {
      const note = (cards.flux as any).componentNote() as string;
      expect(note).not.toContain("<show");
      expect(note).toContain("ccb.save");
      expect(((plain.flux as any).componentNote() as string)).toContain("<show> also takes");
    } finally { await cards.core.shutdown(); await plain.core.shutdown(); }
  });
});

describe("the note for a component the user names with /", () => {
  it("the library's note teaches <card> to a card-writing head and <show> to the other", async () => {
    const h = fixture({});
    try {
      const cardsOnly = h.library.mentionNote("use /status", true) as string;
      expect(cardsOnly).not.toContain("<show");
      expect(cardsOnly).toContain(CARD_TAUGHT);
      expect(cardsOnly).toContain('"status"');
      expect(h.library.mentionNote("use /status", false)).toContain(SHOW_TAUGHT);
      expect(h.library.mentionNote("use /status")).toContain(SHOW_TAUGHT);
    } finally { await h.core.shutdown(); }
  });

  it("the chat's own bot is told by its own flag (Conversations.notes, through the server's mentionNote)", async () => {
    for (const [settings, cards] of [[CARDS, true], [{}, false]] as [Record<string, unknown>, boolean][]) {
      const h = fixture(settings);
      try {
        const note = h.conversations.notes(h.flux, [], "use /status") as string;
        expect(note, JSON.stringify(settings)).toContain('"status"');
        expect(note.includes(SHOW_TAUGHT), JSON.stringify(settings)).toBe(!cards);
        expect(note.includes(CARD_TAUGHT), JSON.stringify(settings)).toBe(cards);
      } finally { await h.core.shutdown(); }
    }
  });

  it("the called-in bot is told by its own flag, not the chat's (the call-in prompt)", async () => {
    // Opposite flags on caller and called-in bot in both directions so reading chat.writesCardsOnly() fails every case.
    const cases: [string, (f: { caller: string; flux: string }) => Record<string, unknown>, boolean, boolean][] = [
      ["flux cards-only, caller plain", ({ flux }) => ({ inlineBlockGuidance: [flux] }), false, true],
      ["flux plain, caller cards-only", ({ caller }) => ({ inlineBlockGuidance: [caller] }), true, false],
    ];
    for (const [label, settings, callerCards, fluxCards] of cases) {
      const h = fixture(settings);
      const asked: string[] = [];
      vi.spyOn(h.flux, "groupTurn").mockImplementation(((text: string) => { asked.push(text); return new Promise(() => {}); }) as any);
      try {
        expect(h.caller.writesCardsOnly(), `${label}: caller`).toBe(callerCards);
        expect(h.flux.writesCardsOnly(), `${label}: flux`).toBe(fluxCards);
        (h.caller as any).add({ id: "U1", role: "user", text: "show /status, @flux-k8s", date: 0 });
        h.conversations.startCallIn(h.caller, [{ id: FLUX, name: "flux-k8s" }], "U1", null);
        await vi.waitFor(() => expect(asked.length).toBe(1));
        expect(asked[0], label).toContain('"status"');
        expect(asked[0]!.includes(SHOW_TAUGHT), label).toBe(!fluxCards);
        expect(asked[0]!.includes(CARD_TAUGHT), label).toBe(fluxCards);
      } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
    }
  });
});
