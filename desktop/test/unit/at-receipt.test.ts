// A bot's @ line that the app delivers to another bot's chat leaves a receipt in the SENDER's chat (the report of
// 2026-11-22: the user told flux-k8s "tell Math"; flux-k8s's whole reply was one `@Math …` line, the app delivered it to
// Math (Math's archive has it at 20:50), and flux-k8s's chat showed nothing: "he does not feel like he reported back; did Math
// receive it?"). The receipt is an app notice ("Sent to @Math."), posted when the callee's turn has actually begun (the
// ask was delivered), once per @, never for a user's @, never waking the sender, never claiming delivery of an @ that was
// refused, busy or failed before it began.
import { describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Core, type CoreOptions } from "../../src/core/server";
import type { Bot, GuestAnswer } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { tempDir } from "../helpers";

const MATH = "6AC64E3A-C7D7-4000-8000-0000000000C1";
const FLUX = "6AC64E3A-C7D7-4000-8000-0000000000C2";
const GKEY_RC = "6AC64E3A-C7D7-4000-8000-0000000000C3";
const REMOTE_BUILD = "6AC64E3A-C7D7-4000-8000-0000000000C4";

function fixture(more: Pick<CoreOptions, "remoteMembers" | "remoteTurn"> = {}) {
  const dir = tempDir("at-receipt");
  const folder = (name: string) => { const f = tempDir(`at-receipt-${name}`); mkdirSync(join(f, ".bot"), { recursive: true }); return f; };
  saveProjectRow(dir, { id: MATH, name: "Math", folder: folder("math"), avatar: "triangle" });
  saveProjectRow(dir, { id: FLUX, name: "flux-k8s", folder: folder("flux"), avatar: "cloud" });
  saveProjectRow(dir, { id: GKEY_RC, name: "gkey-release-candidate", folder: folder("gkey"), avatar: "cloud" });
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0, ...more });
  const bots: Map<string, Bot> = (core as any).bots;
  const conversations = (core as any).conversations;
  const sender = bots.get(FLUX)!, math = bots.get(MATH)!, gkey = bots.get(GKEY_RC)!;
  const notices: string[] = [];
  const woken: string[] = [];
  vi.spyOn(sender, "appNotice").mockImplementation(((text: string) => { notices.push(text); return "n"; }) as any);
  vi.spyOn(sender, "appMessage").mockImplementation(((text: string) => { woken.push(text); return "m"; }) as any);
  // The callees' turns begin for real (onBegin runs); only handing them to an agent is left out.
  for (const bot of [math, gkey]) vi.spyOn(bot as any, "deliver").mockImplementation(async () => {});
  return { core, conversations, sender, math, gkey, notices, woken };
}
type H = ReturnType<typeof fixture>;
const receipts = (h: H) => h.notices.filter((text) => text.startsWith("Sent to"));

/** The callee's turn (called into the sender's chat) ends with `text` as its reply. */
async function answer(bot: Bot, text: string) {
  await vi.waitFor(() => expect((bot as any).turn?.open).toBe(true));
  const turn = (bot as any).turn;
  turn.reply.text = text;
  (bot as any).finishTurn(turn, "done");
}

const ASK = "@Math 請交勘誤稿，我再放進去。";

describe("a bot's @ that the app delivered leaves a receipt in the sender's chat", () => {
  it("the report: flux-k8s's @Math reply, once Math's turn has begun, shows 'Sent to @Math.' and wakes nobody", async () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.sender);
      await vi.waitFor(() => expect((h.math as any).turn?.callIn).toBe(FLUX));
      expect(h.notices).toEqual(["Sent to @Math."]);
      // A receipt is a notice, not a message to the bot: no turn is started for the sender, no extra bot call.
      expect(h.woken).toEqual([]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("Math's answer then shows in the sender's chat and there is still exactly one receipt", async () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.sender);
      await answer(h.math, "收到，稍後交稿。");
      await vi.waitFor(() => expect(h.sender.lines().filter((line) => line.sourceID === MATH).map((line) => line.text)).toEqual(["收到，稍後交稿。"]));
      expect(receipts(h)).toEqual(["Sent to @Math."]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("the same reply heard again gives no second receipt", async () => {
    const h = fixture();
    try {
      const line = { id: "R1", role: "bot" as const, text: ASK, date: 0 };
      h.conversations.receiveBotMention(line, h.sender);
      await vi.waitFor(() => expect((h.math as any).turn?.callIn).toBe(FLUX));
      h.conversations.receiveBotMention(line, h.sender);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(receipts(h)).toEqual(["Sent to @Math."]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("a name written short already has its 'Sent to … (written as …)' notice: still one notice for the @", async () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: "@gkey 測試過了嗎？", date: 0 }, h.sender);
      await vi.waitFor(() => expect((h.gkey as any).turn?.callIn).toBe(FLUX));
      expect(h.notices).toEqual(["Sent to @gkey-release-candidate (written as @gkey)."]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("a bot busy past the wait never took it: no 'Sent to', and the chat says it did not answer, with the reason", async () => {
    const h = fixture();
    try {
      vi.spyOn(h.math, "groupTurn").mockResolvedValue({ kind: "busy" } as GuestAnswer);
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.sender);
      await vi.waitFor(() => expect(h.notices.some((text) => /^Did not answer this time: Math \(busy\)/.test(text))).toBe(true));
      expect(receipts(h)).toEqual([]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("a turn that failed before it began never claims delivery either", async () => {
    const h = fixture();
    try {
      vi.spyOn(h.math, "groupTurn").mockResolvedValue({ kind: "failed", why: "It was removed." } as GuestAnswer);
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.sender);
      await vi.waitFor(() => expect(h.notices.some((text) => /^Did not answer this time: Math \(It was removed\.\)/.test(text))).toBe(true));
      expect(receipts(h)).toEqual([]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("an @ that is refused is 'Not sent', never 'Sent to'", () => {
    const h = fixture();
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: "@Nobody 你好", date: 0 }, h.sender);
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]).toMatch(/^Not sent to @Nobody/);
      expect(receipts(h)).toEqual([]);
    } finally { vi.restoreAllMocks(); }
  });

  it("the user's own @ (no bot asked) leaves no receipt", async () => {
    const h = fixture();
    try {
      h.conversations.startCallIn(h.sender, [{ id: MATH, name: "Math" }], null, "請看一下勘誤");
      await vi.waitFor(() => expect((h.math as any).turn?.callIn).toBe(FLUX));
      expect(h.notices).toEqual([]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("a turn whose start is told twice still leaves one receipt", async () => {
    const h = fixture();
    try {
      vi.spyOn(h.math, "groupTurn").mockImplementation(async (_text, _wait, _within, options) => {
        options?.onBegin?.();
        options?.onBegin?.();
        return { kind: "reply", text: "收到。", steps: [], engine: "claude" } as GuestAnswer;
      });
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: ASK, date: 0 }, h.sender);
      await vi.waitFor(() => expect(h.sender.lines().some((line) => line.sourceID === MATH)).toBe(true));
      expect(receipts(h)).toEqual(["Sent to @Math."]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });

  it("a bot on another machine: its ask only queued there (onBegin), so no 'Sent to'; its answer still comes back", async () => {
    const asked: unknown[] = [];
    const h = fixture({
      remoteMembers: () => [{ id: REMOTE_BUILD, name: "build", server: "srv_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", serverName: "build-box" }],
      remoteTurn: async (call) => { asked.push(call); call.onBegin?.(); return { kind: "reply", text: "Build is green.", steps: [], engine: "claude" }; },
    });
    try {
      h.conversations.receiveBotMention({ id: "R1", role: "bot", text: "@build status?", date: 0 }, h.sender);
      await vi.waitFor(() => expect(h.sender.lines().some((line) => line.sourceID === REMOTE_BUILD && line.text === "Build is green.")).toBe(true));
      expect(asked).toHaveLength(1);
      expect(receipts(h)).toEqual([]);
    } finally { vi.restoreAllMocks(); await h.core.shutdown(); }
  });
});
