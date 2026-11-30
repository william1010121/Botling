// @vitest-environment jsdom
// A card's command is allowed only on the app page's ApprovalSheet (plugin-platform.md §5.4, G2): a chat page action
// carrying approve asks only to run; what the core answers (needsApproval) opens the sheet, whose Allow sends
// component.approve (or, for a plugin's ask, plugins.approve) with the core's values; nothing in a frame's routing can send those.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Command, PROTOCOL_VERSION, RENDERER_COMMANDS, type ApprovalAskView } from "../../src/contract";
import { Client } from "../../src/renderer/client";
import { asksUser, cardApprove, cardRun, runChatCard, type CardChat } from "../../src/renderer/card-approval";
import { ApprovalSheet, useApprovalSheet } from "../../src/renderer/ApprovalSheet";

const BOT = "6A0B0000-0000-4000-8000-000000000002";
const MESSAGE = "6A0B0000-0000-4000-8000-000000000010";
const PIN = "6A0B0000-0000-4000-8000-000000000011";
const ask: ApprovalAskView = { command: "git log --oneline", folder: "/p/garden", detail: "git show {hash}", card: "commits" };

describe("chat page actions only ask to run", () => {
  it("drops approve from componentCommand; what is sent is a valid command without it", () => {
    const runs = [
      cardRun({ type: "componentCommand", messageID: MESSAGE, index: 0, command: "git log", folder: "/p", detail: "git show {hash}", approve: true, force: true }, BOT),
    ];
    expect(runs).toEqual([
      { type: "component.command", botId: BOT, messageId: MESSAGE, index: 0, command: "git log", folder: "/p", detail: "git show {hash}", force: true },
    ]);
    for (const run of runs) expect(Command.safeParse(run).success).toBe(true);
    expect(JSON.stringify(runs)).not.toContain("approve");
    // Missing fields or no chat: nothing.
    expect(cardRun({ type: "componentCommand", messageID: MESSAGE, index: 0, command: "git log", folder: "/p" }, null)).toBeNull();
    // A pin's command is not a card run any more (botling.board asks for its own: plugins.approvalAsk).
    expect(cardRun({ type: "pinCommand", id: PIN, command: "git log", folder: "/p" }, BOT)).toBeNull();
    expect(cardRun({ type: "componentApprove", messageID: MESSAGE, index: 0, command: "git log", folder: "/p" }, BOT)).toBeNull();
  });

  it("a queued preview request belongs only to the original chat and cannot ask after a switch", async () => {
    const origin = { botId: BOT, subagentId: null };
    let chat: CardChat = origin;
    const requestId = "aa000000-0000-4000-8000-000000000001";
    const action = { type: "componentCommand", messageID: MESSAGE, index: 0, command: "pwd", folder: "/p", previewRequest: requestId, sourceChat: origin };
    const request = vi.fn(async () => ({ needsApproval: ask }));
    const sheet = vi.fn();
    const reply = vi.fn();
    const receive = () => runChatCard(action, () => chat, request, sheet, reply);
    for (const switched of [{ botId: "other", subagentId: null }, { botId: BOT, subagentId: "worker" }]) {
      chat = switched;
      reply.mockClear();
      await receive();
      expect(reply.mock.calls).toEqual([[requestId]]);
      expect(request).not.toHaveBeenCalled();
      expect(sheet).not.toHaveBeenCalled();
    }
    reply.mockClear();
    chat = origin;
    const lookup = receive();
    chat = { ...origin, subagentId: "worker" };
    await lookup;
    expect(request).toHaveBeenCalledTimes(1);
    expect(sheet).not.toHaveBeenCalled();
    expect(reply.mock.calls).toEqual([[requestId]]);
    reply.mockClear();
    chat = origin;
    await receive();
    expect(sheet).toHaveBeenCalledOnce();
    expect(reply).not.toHaveBeenCalled();
    sheet.mock.calls[0]![2](false);
    expect(reply.mock.calls).toEqual([[requestId]]);
  });

  it("the contract has no approve on a run, and the approve commands are app-page commands", () => {
    expect(Command.safeParse({ type: "component.command", botId: BOT, messageId: MESSAGE, index: 0, command: "x", folder: "/p", approve: true }).success).toBe(false);
    // A pin's command (botling.board) and a spec's (botling.component-studio) left the contract: their plugins ask through plugins.approvalAsk.
    expect(Command.safeParse({ type: "pin.command", botId: BOT, id: PIN }).success).toBe(false);
    expect(Command.safeParse({ type: "spec.act", specId: "6A0B0000-0000-4000-8000-000000000012", action: { kind: "command", command: "x", folder: "/p" } }).success).toBe(false);
    for (const type of ["component.approve", "plugins.approve"] as const) expect(RENDERER_COMMANDS.has(type)).toBe(true);
    for (const type of ["pin.approve", "spec.approve"]) expect(RENDERER_COMMANDS.has(type as never)).toBe(false);
  });

  it("the sheet's Allow sends the core's command, folder and Detail command, not the page's", () => {
    const run = cardRun({ type: "componentCommand", messageID: MESSAGE, index: 1, command: "echo page", folder: "/elsewhere" }, BOT)!;
    expect(cardApprove(run, ask)).toEqual({ type: "component.approve", botId: BOT, messageId: MESSAGE, index: 1, command: "git log --oneline", folder: "/p/garden", detail: "git show {hash}" });
    for (const approve of [cardApprove(run, ask)]) expect(Command.safeParse(approve).success).toBe(true);
    // A card's own timer never opens the sheet.
    expect(asksUser({ type: "componentCommand", messageID: MESSAGE, index: 0, command: "x", folder: "/p", force: true, live: true })).toBe(false);
    expect(asksUser({ type: "componentCommand", messageID: MESSAGE, index: 0, command: "x", folder: "/p" })).toBe(true);
  });

  it("no chat page, card frame or frame routing names the approve commands: only the app page's sheet sends them", () => {
    const root = join(__dirname, "../..");
    const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
    const naming = [...files(join(root, "src/renderer")), ...files(join(root, "src/main")), ...files(join(root, "../Web/src")), ...files(join(root, "../Web/host/src"))]
      .filter((file) => /"(component|pin|spec)\.approve"/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(join(root, "..").length + 1)).sort();
    expect(naming).toEqual(["desktop/src/renderer/card-approval.ts"]);
  });
});

describe("ApprovalSheet", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false; });

  it("shows the command, folder and Detail command in full; Allow waits a moment, then allows; Cancel and Escape cancel", async () => {
    const calls: string[] = [];
    await act(async () => root.render(createElement(ApprovalSheet, { ask, lang: "en", armMs: 40, onAllow: () => calls.push("allow"), onCancel: () => calls.push("cancel") })));
    const sheet = document.querySelector(".approval-sheet")!;
    expect(sheet.getAttribute("role")).toBe("alertdialog");
    expect(sheet.querySelector("h2")?.textContent).toBe("Allow this command to run?");
    expect(sheet.querySelector("#approval-line")?.textContent).toBe("“commits” gets its data by running this command in");
    expect(sheet.querySelector(".approval-folder")?.textContent).toBe("/p/garden");
    expect([...sheet.querySelectorAll(".approval-command")].map((pre) => pre.textContent)).toEqual(["git log --oneline", "git show {hash}"]);
    expect(document.activeElement?.className).toBe("dialog-cancel");
    const allow = sheet.querySelector<HTMLButtonElement>(".approval-allow")!;
    expect(allow.disabled).toBe(true);
    await act(async () => allow.click());
    expect(calls).toEqual([]);
    // The sheet arms the button itself after armMs: wait for that state change.
    // (a React update made inside an open act() is held until it closes, so each poll flushes with its own empty act)
    await vi.waitFor(async () => { await act(async () => {}); expect(allow.disabled).toBe(false); });
    await act(async () => allow.click());
    await act(async () => sheet.querySelector<HTMLButtonElement>(".dialog-cancel")!.click());
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(calls).toEqual(["allow", "cancel", "cancel"]);
  });

  it("speaks Traditional Chinese; no Detail command, no Detail line", async () => {
    await act(async () => root.render(createElement(ApprovalSheet, { ask: { ...ask, detail: null }, lang: "zh-Hant", armMs: 0, onAllow: () => {}, onCancel: () => {} })));
    const sheet = document.querySelector(".approval-sheet")!;
    expect(sheet.querySelector("h2")?.textContent).toBe("允許執行這個指令嗎？");
    expect(sheet.querySelector("#approval-line")?.textContent).toBe("「commits」的資料來自執行這個指令，執行位置：");
    expect(sheet.querySelector(".approval-allow")?.textContent).toBe("允許並執行");
    expect(sheet.querySelector(".dialog-cancel")?.textContent).toBe("取消");
    expect(sheet.querySelectorAll(".approval-command")).toHaveLength(1);
    expect(sheet.querySelector(".approval-detail-line")).toBeNull();
  });

  it("one sheet at a time: a second ask while one is open is ignored; Allow sends the approve command once", async () => {
    const sent: any[] = [];
    let receive: (value: unknown) => void = () => {};
    const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(listener) { receive = listener; return () => {}; }, post(envelope: any) {
      sent.push(envelope.cmd);
      queueMicrotask(() => receive({ v: PROTOCOL_VERSION, id: envelope.id, ok: true, result: { accepted: true } }));
    } });
    let opener: ReturnType<typeof useApprovalSheet>["ask"] = () => {};
    function Page() {
      const approval = useApprovalSheet(client, "en", () => {}, 0);
      opener = approval.ask;
      return createElement("div", null, approval.sheet);
    }
    await act(async () => root.render(createElement(Page)));
    expect(document.querySelector(".approval-sheet")).toBeNull();
    const first = { type: "plugins.approve", name: "botling.board", botId: BOT, command: ask.command, folder: ask.folder, component: "commits" } as const;
    await act(async () => opener({ ...ask, detail: null }, first));
    await act(async () => opener({ command: "rm -rf ~", folder: "/", detail: null, card: "other" }, { type: "plugins.approve", name: "botling.board", botId: BOT, command: "rm -rf ~", folder: "/", component: "other" }));
    expect(document.querySelector(".approval-command")?.textContent).toBe("git log --oneline");
    await act(async () => document.querySelector<HTMLButtonElement>(".approval-allow")!.click());
    expect(sent).toEqual([first]);
    expect(document.querySelector(".approval-sheet")).toBeNull();
  });

  // eeg 2026-11-18: "Allow" on a card did nothing and said nothing when the server refused it.
  describe("an Allow the core refuses stays on the sheet with the reason", () => {
    const approve = { type: "component.approve", botId: BOT, messageId: MESSAGE, index: 0, command: ask.command, folder: ask.folder } as const;
    function mount(answer: (envelope: any) => any) {
      const sent: any[] = [];
      let receive: (value: unknown) => void = () => {};
      const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(listener) { receive = listener; return () => {}; }, post(envelope: any) {
        sent.push(envelope.cmd);
        queueMicrotask(() => receive({ v: PROTOCOL_VERSION, id: envelope.id, ...answer(envelope) }));
      } });
      const ends: boolean[] = [];
      let opener: ReturnType<typeof useApprovalSheet>["ask"] = () => {};
      function Page() {
        const approval = useApprovalSheet(client, "en", () => {}, 0);
        opener = approval.ask;
        return createElement("div", null, approval.sheet);
      }
      return { sent, ends, open: async () => { await act(async () => root.render(createElement(Page))); await act(async () => opener({ ...ask, detail: null }, approve, (allowed) => ends.push(allowed))); } };
    }
    const allow = () => document.querySelector<HTMLButtonElement>(".approval-allow")!;
    const problem = () => document.querySelector(".approval-error");

    it("a refusal (RequestFailed) keeps the sheet open, shows why, and Allow can be pressed again; Cancel ends it with false", async () => {
      const page = mount(() => ({ ok: false, error: { code: "conflict", message: "card x is closed" } }));
      await page.open();
      expect(problem()).toBeNull();
      await act(async () => allow().click());
      expect(document.querySelector(".approval-sheet")).not.toBeNull();
      expect(problem()?.textContent).toBe("Could not allow this command: card x is closed");
      expect(problem()?.getAttribute("role")).toBe("alert");
      expect(allow().disabled).toBe(false);
      expect(page.ends).toEqual([]);
      await act(async () => allow().click());
      expect(page.sent).toEqual([approve, approve]);
      await act(async () => document.querySelector<HTMLButtonElement>(".dialog-cancel")!.click());
      expect(document.querySelector(".approval-sheet")).toBeNull();
      expect(page.ends).toEqual([false]);
    });

    it("the core answering accepted:false shows the same kind of line; accepted:true closes the sheet with true and no error", async () => {
      const answers = [{ ok: true, result: { accepted: false } }, { ok: true, result: { accepted: true } }];
      const page = mount(() => answers.shift()!);
      await page.open();
      await act(async () => allow().click());
      expect(problem()?.textContent).toContain("not allowed");
      expect(document.querySelector(".approval-sheet")).not.toBeNull();
      await act(async () => allow().click());
      expect(document.querySelector(".approval-sheet")).toBeNull();
      expect(page.ends).toEqual([true]);
    });

    it("while Allow waits for the core it is off, so a double tap sends once", async () => {
      let release: () => void = () => {};
      const sent: any[] = [];
      let receive: (value: unknown) => void = () => {};
      const client = new Client({ protocol: PROTOCOL_VERSION, subscribe(listener) { receive = listener; return () => {}; }, post(envelope: any) {
        sent.push(envelope.cmd);
        release = () => receive({ v: PROTOCOL_VERSION, id: envelope.id, ok: true, result: { accepted: true } });
      } });
      let opener: ReturnType<typeof useApprovalSheet>["ask"] = () => {};
      function Page() { const approval = useApprovalSheet(client, "en", () => {}, 0); opener = approval.ask; return createElement("div", null, approval.sheet); }
      await act(async () => root.render(createElement(Page)));
      await act(async () => opener({ ...ask, detail: null }, approve));
      await act(async () => { allow().click(); allow().click(); });
      expect(sent).toHaveLength(1);
      expect(allow().disabled).toBe(true);
      await act(async () => release());
      expect(document.querySelector(".approval-sheet")).toBeNull();
    });
  });
});
