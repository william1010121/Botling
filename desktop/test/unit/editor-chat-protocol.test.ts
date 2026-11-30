import { expect, it } from "vitest";
import { EDITOR_CHANNEL, EDITOR_URL, type EditorPacket } from "../../src/editor-host-wire";
import { EditorHostBoundary } from "../../src/main/editor-host-boundary";
import { editorBridge } from "../../src/preload/editor-bridge";
import type { FrameMessage, ShellMessage } from "../../src/renderer/chat-frame/protocol";

type Samples<T extends { botling: string }> = {
  [K in T["botling"]]: { native: boolean; messages: Extract<T, { botling: K }>[] };
};

const botId = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const request = "00000000-0000-4000-8000-000000000003";
const version = "00000000-0000-4000-8000-000000000004";
const state = { botID: botId, botName: "Review", messages: [], working: false, avatar: "", placeholder: "",
  replyingTo: null, pendingFiles: [], components: {}, workflowEnabled: true };
const extras = { botId, running: false, states: {} };
const plan = { id: request, goal: "Review", workspace: "/work", steps: [] };

// Indexed by the renderer's unions so every new message needs a fixture and an explicit routing decision.
const up = {
  action: { native: true, messages: [{ botling: "action", action: { type: "send", text: "Hello" } }] },
  workflow: { native: true, messages: [
    { botling: "workflow", id, command: { type: "workflow.plan", botId, request, goal: "Review" } },
    { botling: "workflow", id, command: { type: "workflow.plan", botId, request, goal: '漢\\\n"'.repeat(1_000),
      revision: { request: id, instruction: '漢\\\n"'.repeat(500) } } },
    { botling: "workflow", id, command: { type: "workflow.status", botId } },
    { botling: "workflow", id, command: { type: "workflow.status", botId, request, after: version } },
    { botling: "workflow", id, command: { type: "workflow.action", botId, request, action: "approve" } },
    { botling: "workflow", id, command: { type: "workflow.action", botId, request, action: "cancel" } },
  ] },
  stop: { native: true, messages: [{ botling: "stop" }] },
  // Input recovery is installed only for iframe chat.
  composerIntent: { native: false, messages: [{ botling: "composerIntent", value: true, recoveryUntil: 1, startedAt: 0 }] },
  hostObservation: { native: true, messages: [{ botling: "hostObservation", chatId: botId, intentEpoch: 0, revision: 1 }] },
  page: { native: true, messages: [{ botling: "page", id: 1, html: "<p>Page</p>" }] },
  composerBarAsk: { native: true, messages: [{ botling: "composerBarAsk" }] },
  composerBarFrame: { native: true, messages: [{ botling: "composerBarFrame", frame: "compact", data: { type: "ready" } }] },
  floatAct: { native: true, messages: [{ botling: "floatAct", act: "dock" }] },
  floatDrag: { native: true, messages: [{ botling: "floatDrag", kind: "move", phase: "move", dx: 1, dy: 0 }] },
} satisfies Samples<FrameMessage>;

const down = {
  composerBar: { native: true, messages: [{ botling: "composerBar", bar: null }] },
  floatChrome: { native: true, messages: [{ botling: "floatChrome", chrome: null }] },
  composerBarReply: { native: true, messages: [{ botling: "composerBarReply", frame: "compact", data: null }] },
  composerModelsResult: { native: true, messages: [{ botling: "composerModelsResult", requestID: 1,
    value: { models: [], status: "ready", message: "" } }] },
  projectFilesResult: { native: true, messages: [{ botling: "projectFilesResult", requestID: 1, value: { files: [], limited: false } }] },
  composerResult: { native: true, messages: [
    { botling: "composerResult", requestID: id, ok: true },
    { botling: "composerResult", requestID: id, ok: false, error: "Send failed" },
    { botling: "composerResult", requestID: id, ok: false, uncertain: true },
  ] },
  taskOutput: { native: true, messages: [{ botling: "taskOutput", botID: botId, messageID: id, taskID: "task", text: "Done" }] },
  shortcuts: { native: true, messages: [{ botling: "shortcuts", bindings: {}, commands: {} }] },
  runCommand: { native: true, messages: [{ botling: "runCommand", id: "plugin.command" }] },
  state: { native: true, messages: [{ botling: "state", revision: 1, state, extras }] },
  stateDelta: { native: true, messages: [{ botling: "stateDelta", botID: botId, baseRevision: 1, revision: 2,
    patch: { order: [], changed: [] }, extras }] },
  answerWithSaved: { native: true, messages: [{ botling: "answerWithSaved", botID: botId, requestID: 1, chosen: "codex" }] },
  page: { native: true, messages: [{ botling: "page", id: 1, url: "botling-card://page/test" }] },
  componentTokens: { native: true, messages: [{ botling: "componentTokens", tokens: { "--ccb-custom": "1" } }] },
  plugins: { native: true, messages: [{ botling: "plugins", specs: [] }] },
  hostReply: { native: true, messages: [{ botling: "hostReply", callID: 1, ok: true, value: null }] },
  previewReply: { native: true, messages: [{ botling: "previewReply", request }] },
  approvalReply: { native: true, messages: [{ botling: "approvalReply", requestId: 1, allowed: true }] },
  // TakeoverPage sends these to its own iframe.
  pluginEvent: { native: false, messages: [{ botling: "pluginEvent", plugin: "plugin", name: "updated", data: null }] },
  workflowReply: { native: true, messages: [
    { botling: "workflowReply", id, status: undefined, error: undefined },
    { botling: "workflowReply", id, status: { kind: "idle", version: "" } },
    { botling: "workflowReply", id, status: { kind: "planning", version } },
    { botling: "workflowReply", id, status: { kind: "unavailable", version, reason: "headFailed" } },
    { botling: "workflowReply", id, status: { kind: "review", version, plan } },
    { botling: "workflowReply", id, status: { kind: "run", version,
      run: { plan, state: "running", steps: [], report: null } } },
    { botling: "workflowReply", id, error: "disconnected" },
  ] },
  detailReply: { native: true, messages: [{ botling: "detailReply", requestID: 1, ok: true, value: "Detail" }] },
  focus: { native: true, messages: [{ botling: "focus" }] },
  jumpTo: { native: true, messages: [{ botling: "jumpTo", botID: botId, messageID: id }] },
  composerQuote: { native: true, messages: [{ botling: "composerQuote", requestID: 1, botID: botId, text: "Quote", focus: true }] },
  // ChatFrame sends focus recovery directly to the iframe.
  recoverFocus: { native: false, messages: [{ botling: "recoverFocus" }] },
} satisfies Samples<ShellMessage>;

function fixture(direction: "up" | "down") {
  const boundary = new EditorHostBoundary();
  const shell = { id: 1, mainFrame: { url: "app://botling/index.html" }, isDestroyed: () => false };
  const editor = { id: 2, mainFrame: { url: EDITOR_URL }, isDestroyed: () => false };
  const stamp = boundary.bind(shell, editor);
  const [sender, recipient] = direction === "up" ? [editor, shell] : [shell, editor];
  const [senderRole, recipientRole] = direction === "up" ? ["editor", "shell"] as const : ["shell", "editor"] as const;
  const destination = direction === "up" ? EDITOR_CHANNEL.shell : EDITOR_CHANNEL.down;
  const receiver = new Map<string, (event: unknown, value: unknown) => void>();
  const target = editorBridge({ on: (channel, fn) => receiver.set(channel, fn), send() {} }, recipientRole);
  receiver.get(EDITOR_CHANNEL.bound)!({}, stamp);
  const received: unknown[] = [];
  target.subscribe(notice => { if ("message" in notice) received.push(notice.message); });
  let sent = 0;
  let routed = 0;
  const source = editorBridge({
    on: (channel, fn) => { if (channel === EDITOR_CHANNEL.bound) fn({}, stamp); },
    send(channel, packet) {
      ++sent;
      expect(channel).toBe(EDITOR_CHANNEL[direction]);
      const route = boundary.route(direction, { sender, senderFrame: sender.mainFrame }, packet);
      if (route) {
        ++routed;
        expect(route.recipient).toBe(recipient);
        receiver.get(destination)!({}, route.packet);
      }
    },
  }, senderRole);
  return {
    check(message: unknown, allowed: boolean) {
      expect(source.post(message)).toBe(allowed);
      expect(sent).toBe(Number(allowed));
      expect(routed).toBe(Number(allowed));
      expect(received).toEqual(allowed ? [message] : []);
      if (!allowed) {
        const packet = { stamp, message } satisfies EditorPacket;
        expect(boundary.route(direction, { sender, senderFrame: sender.mainFrame }, packet)).toBeNull();
        receiver.get(destination)!({}, packet);
        expect(received).toEqual([]);
      }
    },
  };
}

for (const [direction, samples] of [["up", up], ["down", down]] as const) {
  for (const [name, { native, messages }] of Object.entries(samples)) {
    it(`${direction} ${name} ${native ? "crosses" : "stays off"} the native editor bridge`, () => {
      for (const message of messages) fixture(direction).check(message, native);
    });
  }
}

it("rejects workflow packets outside the command, reply and direction contract", () => {
  const [send] = up.workflow.messages;
  const [reply] = down.workflowReply.messages;
  for (const message of [reply, { ...send, id: 1 }, { ...send, extra: 1 }, { ...send, command: { type: "settings.set" } },
    { ...send, command: { ...send.command, goal: "x".repeat(4_001) } }]) fixture("up").check(message, false);
  for (const message of [send, { ...reply, id: "invalid" }, { ...reply, extra: 1 }, { ...reply, error: "provider secret" },
    { ...reply, error: "disconnected", status: { kind: "idle", version: "" } },
    { ...reply, status: { kind: "missing", version } }]) fixture("down").check(message, false);
  fixture("down").check({ botling: "composerResult", requestID: id, ok: true, uncertain: true }, false);
});
