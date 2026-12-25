// What the boundaries that check their input with Zod accept and refuse: a bot view off the stream, a split chart, the
// editor wire's messages, a restored composer journal, a web part's source and a bot's visual switches.
import { describe, expect, it, vi } from "vitest";
import { guard } from "../../src/contract/guard";
import { CHAT_HTML_DOCUMENT_LIMIT, HTML_PART_BYTES, isHtmlSplit } from "../../src/contract/html-render";
import { editorMessageAllowed } from "../../src/editor-host-wire";
import { bundleMatches } from "../../src/contract/bundle-ref";
import { fillSources } from "../../src/main-v3/web-by-ref";
import { graphicOf } from "../../src/remote/graphic";
import { botOfBody } from "../../src/remote/kept";
import { ComposerRequests } from "../../src/renderer/chat-frame/composer-requests";
import { z } from "zod";

const bot = () => ({
  id: "B1", name: "n", role: "r", avatar: "a", folder: "/f", phase: "idle", working: false, unread: 0, approvals: 0,
  problem: null as unknown, job: "j" as unknown, subagentRows: [{ id: "w", title: "t", extra: 1 }] as unknown[], laterField: { kept: true },
});

describe("a bot view off the stream", () => {
  it("is taken as it is, fields of another build included, with any number", () => {
    const view = { ...bot(), unread: Infinity };
    expect(botOfBody({ bot: view })).toBe(view);
  });

  it.each([
    ["no problem field", { problem: undefined }], ["a numeric job", { job: 1 }], ["a text count", { unread: "0" }],
    ["a row without a title", { subagentRows: [{ id: "w" }] }], ["no rows", { subagentRows: null }], ["no id", { id: undefined }],
    ["a text flag", { working: "no" }], ["a numeric folder", { folder: 1 }],
  ])("is refused with %s", (_name, change) => {
    expect(botOfBody({ bot: { ...bot(), ...change } })).toBeNull();
  });

  it.each([null, undefined, {}, { bot: null }, { bot: "B1" }])("is refused as %j", (body) => {
    expect(botOfBody(body)).toBeNull();
  });
});

describe("a split chart", () => {
  const split = { parts: 2, bytes: HTML_PART_BYTES + 1, sha256: "a".repeat(64) };

  it("is accepted at both ends", () => {
    expect(isHtmlSplit(split)).toBe(true);
    expect(isHtmlSplit({ ...split, bytes: CHAT_HTML_DOCUMENT_LIMIT, parts: CHAT_HTML_DOCUMENT_LIMIT / HTML_PART_BYTES })).toBe(true);
  });

  it.each([
    { ...split, extra: 1 }, { parts: 2, bytes: split.bytes }, { ...split, bytes: HTML_PART_BYTES, parts: 1 },
    { ...split, bytes: CHAT_HTML_DOCUMENT_LIMIT + 1, parts: 17 }, { ...split, bytes: split.bytes + 0.5 }, { ...split, parts: 3 },
    { ...split, parts: "2" }, { ...split, sha256: "A".repeat(64) }, { ...split, sha256: 1 }, null, [], "split",
  ])("is refused: %j", (value) => {
    expect(isHtmlSplit(value)).toBe(false);
  });
});

describe("the editor wire", () => {
  const ok = (message: Record<string, unknown>) => editorMessageAllowed("down", message);
  const text = (length: number) => "x".repeat(length);
  const messages: Array<[string, Record<string, unknown>, Record<string, number>]> = [
    ["jumpTo", { botID: "b", messageID: "m" }, { botID: 160, messageID: 4000 }],
    ["ticketCards", { botID: "b", cards: [] }, { botID: 160 }],
    ["ticketAsk", { botID: "b", ticket: "T-1", words: "w" }, { botID: 160, ticket: 16, words: 2000 }],
    ["answerFailed", { botID: "b", messageID: "m", words: ["w"] }, { botID: 160, messageID: 4000 }],
    ["composerQuote", { requestID: 1, botID: "b", text: "t", focus: true }, { botID: 160, text: 200_000 }],
  ];

  it.each(messages)("%s takes each text from one character to its limit, and nothing else", (botling, fields, limits) => {
    const message = { botling, ...fields };
    expect(ok(message)).toBe(true);
    expect(ok({ ...message, extra: 1 })).toBe(false);
    for (const [field, limit] of Object.entries(limits)) {
      expect(ok({ ...message, [field]: text(limit) }), field).toBe(true);
      for (const bad of ["", text(limit + 1), 1, undefined]) expect(ok({ ...message, [field]: bad }), field).toBe(false);
    }
  });

  // The limits are of `.length` (UTF-16 units): an emoji is two, so half as many of them as the limit fit.
  it.each(messages)("%s counts an emoji as two characters", (botling, fields, limits) => {
    const message = { botling, ...fields };
    for (const [field, limit] of Object.entries(limits)) {
      expect(ok({ ...message, [field]: "😀".repeat(limit / 2) }), field).toBe(true);
      expect(ok({ ...message, [field]: "😀".repeat(limit / 2 + 1) }), field).toBe(false);
    }
    if ("ticket" in limits) expect(ok({ ...message, ticket: "😀".repeat(9) })).toBe(false);
  });
});

it("counts an emoji as two characters in a journalled send's ids", () => {
  const send = { requestID: "😀".repeat(40), botID: "😀".repeat(80), type: "send" };
  const stored = [send, { ...send, requestID: "😀".repeat(41) }, { ...send, botID: "😀".repeat(81) }];
  const storage = { getItem: () => JSON.stringify(stored), setItem: vi.fn(), removeItem: vi.fn() };
  expect(new ComposerRequests(() => true, () => {}, storage).unknown()).toEqual([{ ...send, uncertain: true }]);
});

it("restores only well-shaped sends from the composer journal", () => {
  const send = { requestID: "r".repeat(80), botID: "b".repeat(160), type: "send", later: 1 };
  const stored = [
    send, { ...send, requestID: "r".repeat(81) }, { ...send, botID: "b".repeat(161) }, { ...send, requestID: "other", type: "pickFiles" },
    { requestID: 1, botID: "b", type: "send" }, { requestID: "no-bot", type: "send" }, null, "send",
  ];
  const storage = { getItem: () => JSON.stringify(stored), setItem: vi.fn(), removeItem: vi.fn() };
  expect(new ComposerRequests(() => true, () => {}, storage).unknown()).toEqual([
    { requestID: send.requestID, botID: send.botID, type: "send", uncertain: true },
  ]);
});

it("asks for a web part's source only by a plugin name, and takes only a non-empty source as given", async () => {
  const text = "export default 1;";
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((n) => n.toString(16).padStart(2, "0")).join("");
  const ref = `sha256:${hex}`;
  expect(await bundleMatches(text, ref)).toBe(true);
  const fetch = vi.fn(async () => text);
  const made = await fillSources({ specs: [{ name: "note", sourceRef: ref, source: "" }] }, fetch, new Map());
  expect(made).toEqual({ answer: { specs: [{ name: "note", source: text }] }, missing: [] });
  fetch.mockClear();
  for (const name of ["../x", "", 1, undefined]) {
    expect((await fillSources({ specs: [{ name, sourceRef: ref }] }, fetch, new Map())).missing).toEqual([ref]);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("says a bot's visual switch only when it is a boolean", () => {
  expect(graphicOf({ graphicMode: false } as never)).toEqual({ on: false });
  expect(graphicOf({ graphicMode: "true" } as never)).toEqual({});
});

it("guards without replacing the value", () => {
  const value = { a: "x", later: 1 };
  expect(guard(z.looseObject({ a: z.string() }))(value)).toBe(true);
  expect(value).toEqual({ a: "x", later: 1 });
});
