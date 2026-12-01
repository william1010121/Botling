import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MESSAGE_TEXT_LIMIT, MessageView } from "../../src/contract/views";
import { NO_LONGER_NEEDED } from "../../src/core/bot/types";
import { messageView } from "../../src/core/bot/view-functions";
import { isOpenQuestion, type ChatRecord } from "../../src/core/store/records";
import {
  Entry, FRAME_LIMIT, GENESIS_HASH, canonicalJson, checkMessage, decodeFrame, encodeFrame, entryHashInput,
  type EntryContent, type MessageOf,
} from "../../src/protocol";
import { decodeStoredMessage, encodeMessagePayload } from "../../src/server/botstore/message-codec";
import { BODY_BYTES_LIMIT, fitBody } from "../../src/server/effects/fit";
import { chatLine, codecBotId, fullChatLine, maxEscapedText, messageParent } from "../fixtures/message-codec";

function roundTrip(original: ChatRecord, view = messageView(original)) {
  const parent = messageParent(view);
  const payload = encodeMessagePayload(parent, original);
  const decoded = decodeStoredMessage(parent, payload);
  if (decoded.fidelity !== "exact") throw new Error("Expected an exact record");
  expect(canonicalJson(decoded.record)).toBe(canonicalJson(JSON.parse(JSON.stringify(original))));
  return { payload, record: decoded.record };
}

function batch(kind: "message.added" | "message.updated", body: Entry["body"]): MessageOf<"batch"> {
  const content: EntryContent = {
    stream: `bot:${codecBotId}`, seq: 7, logId: "codec-log", hlc: { ms: 123, c: 0 }, kind, body,
  };
  const hash = createHash("sha256").update(entryHashInput(GENESIS_HASH, content)).digest("hex");
  return {
    t: "batch", stream: content.stream, from: content.seq, to: content.seq, logId: content.logId,
    prevHash: GENESIS_HASH, entries: [{ ...content, hash }], more: false,
  };
}

describe("Core-local message codec", () => {
  it("restores every declared field and private extension from a normalized view", () => {
    const { original, view } = fullChatLine();
    expect(view).toMatchObject({
      answer: "等轉交", queued: true, sourceId: original.sourceID?.toUpperCase(), seenBy: ["claude", "codex"],
      attachments: expect.arrayContaining([{ name: "null", kind: "file", url: "file:///dev/null", missing: true }]),
    });
    expect(view.choices).toHaveLength(20);
    expect(view.steps).toHaveLength(500);
    expect(view.steps?.[0]?.id).toBe("1");
    expect(view.reactions).toHaveLength(60);

    const { record } = roundTrip(original, view);
    expect(record).toMatchObject({
      answer: original.answer, pendingAnswer: { answer: "等轉交", to: "目的地" }, interrupted: false,
    });
    for (const name of ["approval", "previews", "component", "specs", "queued"]) {
      expect(Object.hasOwn(record, name)).toBe(false);
    }
  });

  it("keeps reversible choices, grouped picks, step times, and attachment URLs out of the residual", () => {
    const choices = [{ label: "甲", recommended: true }, { label: "乙", detail: "原文", recommended: false }];
    const original = chatLine({
      choices, chosen: 0, answer: "甲", questions: [{ question: "選項", multiple: true, options: choices }],
      picks: [{ options: [0, 1], notes: { 1: "乙", 0: "甲" } }], permissionTool: "Read",
      steps: [{ id: "step-1", kind: "message", title: "文字", done: true, failed: false, from: "user", at: 5 }],
      attachments: [{ url: "https://example.invalid/image.png", kind: "image" }],
      decisionID: "decision-1", turnID: "turn-1", sourceID: codecBotId, state: "done",
    });
    const view = messageView(original, { expires: 1_000 });
    expect(view.approval?.expires).toBe("1970-01-01T00:00:01.000Z");
    const { payload, record } = roundTrip(original, view);
    expect(JSON.parse(payload)).toEqual({ version: 1, parent: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(record.permissionTool).toBe("Read");
    expect(Object.hasOwn(record, "approval")).toBe(false);
  });

  it("distinguishes absent, null, empty arrays and false even when the fitted view is identical", () => {
    const original = chatLine({ choices: [{ label: "甲", recommended: false }] });
    const sameProjection = chatLine({ choices: original.choices, chosen: undefined, answer: undefined });
    // Historical Core records can have explicit nulls in optional fields. isChatRecord permits these.
    const historical = JSON.parse(JSON.stringify({
      ...original, chosen: null, answer: null, attachments: [], interrupted: false, seenBy: [],
    })) as ChatRecord;
    const view = messageView(original);
    expect(messageView(historical)).toStrictEqual(view);
    const absent = roundTrip(original, view);
    const present = roundTrip(historical, view);
    expect(Object.hasOwn(absent.record, "chosen")).toBe(false);
    expect(Object.hasOwn(absent.record, "answer")).toBe(false);
    expect(present.record).toMatchObject({ chosen: null, answer: null, attachments: [], interrupted: false, seenBy: [] });
    expect(present.payload).not.toBe(absent.payload);
    expect(roundTrip(sameProjection, view).payload).toBe(absent.payload);
  });

  it("keeps a held pick separate from a real pick shown under the same index", () => {
    const choices = [{ label: "甲", recommended: false }];
    const open = chatLine({ choices });
    const held = chatLine({ choices, pendingAnswer: { chosen: 0, to: "目的地" } });
    const heldView: MessageView = { ...messageView(open), queued: true, chosen: 0 };
    const waiting = roundTrip(held, heldView).record;
    const answered = roundTrip(chatLine({ choices, chosen: 0 }), { ...heldView, queued: false }).record;
    expect(waiting.pendingAnswer).toStrictEqual({ chosen: 0, to: "目的地" });
    expect(Object.hasOwn(waiting, "chosen")).toBe(false);
    expect(isOpenQuestion(waiting)).toBe(false);
    expect(answered.chosen).toBe(0);
    expect(Object.hasOwn(answered, "pendingAnswer")).toBe(false);
  });

  it("removes a synthesized invalidation label while preserving the same text as a literal answer", () => {
    const choices = [{ label: "甲", recommended: false }];
    const invalidated = chatLine({ choices, questionInvalidatedAt: "2026-12-01T00:00:00.000Z" });
    const answered = chatLine({ choices, answer: NO_LONGER_NEEDED });
    const view = messageView(invalidated);
    expect(messageView(answered)).toStrictEqual(view);
    const system = roundTrip(invalidated, view);
    const user = roundTrip(answered, view);
    expect(Object.hasOwn(system.record, "answer")).toBe(false);
    expect(system.record.questionInvalidatedAt).toBe(invalidated.questionInvalidatedAt);
    expect(isOpenQuestion(system.record)).toBe(false);
    expect(user.record.answer).toBe(NO_LONGER_NEEDED);
    expect(Object.hasOwn(user.record, "questionInvalidatedAt")).toBe(false);
    expect(JSON.parse(system.payload).absent).toEqual(["answer"]);
  });

  it("recovers the stored date when the historical view has no parseable ISO time", () => {
    const original = chatLine();
    const view = { ...messageView(original), time: "2026" };
    const { payload } = roundTrip(original, view);
    expect(JSON.parse(payload).values).toStrictEqual([["date", original.date]]);
  });

  it("preserves prototype-named extension keys as JSON data and ignores object key ordering", () => {
    const extension = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"b":1,"a":2},"toString":"data"}');
    const reordered = JSON.parse('{"toString":"data","constructor":{"a":2,"b":1},"__proto__":{"polluted":true}}');
    const original = chatLine({ ...extension, outer: extension });
    const { payload, record } = roundTrip(original);
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(record, "__proto__")?.value).toEqual({ polluted: true });
    expect(Object.hasOwn(record, "constructor")).toBe(true);
    expect(Object.hasOwn(record, "toString")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(record.outer, "__proto__")?.value).toEqual({ polluted: true });
    expect(roundTrip(chatLine({ ...reordered, outer: reordered })).payload).toBe(payload);
    expect(roundTrip(chatLine({ ...extension, outer: { ...extension, order: [1, 2] } })).payload)
      .not.toBe(roundTrip(chatLine({ ...extension, outer: { ...extension, order: [2, 1] } })).payload);
  });

  it("exposes view-only lines for history without releasing a Core record or inferring provenance", () => {
    const { view } = fullChatLine();
    const openView = { ...view, chosen: null, answer: null, queued: false, ignoredAt: undefined };
    for (const body of [view, openView, { ...view, id: "wire-only-id", time: "" }]) {
      const decoded = decodeStoredMessage(messageParent(body));
      expect(decoded).toStrictEqual({ fidelity: "view-only", view: body });
      expect(Object.hasOwn(decoded, "record")).toBe(false);
    }
  });

  it("rejects invalid parents and prevents encoding a mismatched record", () => {
    const original = chatLine();
    const body = messageView(original);
    const parent = messageParent(body);

    expect(() => decodeStoredMessage({ ...parent, msgId: codecBotId })).toThrow("Invalid message parent");
    expect(() => decodeStoredMessage({ ...parent, rev: 0 })).toThrow("Invalid message parent");
    expect(() => decodeStoredMessage({ ...parent, body: { ...body, role: "unknown" } })).toThrow("Invalid message parent");
    expect(() => encodeMessagePayload(parent, { ...original, id: codecBotId })).toThrow("does not match its parent");
    expect(() => encodeMessagePayload(parent, { ...original, role: "notice" })).toThrow("does not match its parent");
    expect(() => encodeMessagePayload(parent, { ...original, date: Infinity })).toThrow("does not match its parent");
  });

  it("rejects stale payloads by bot, message, revision, or fitted body", () => {
    const original = chatLine({ session: "kept" });
    const body = messageView(original);
    const parent = messageParent(body);
    const payload = encodeMessagePayload(parent, original);
    for (const other of [
      { ...parent, botId: body.id },
      { ...parent, msgId: codecBotId, body: { ...body, id: codecBotId } },
      { ...parent, rev: parent.rev + 1 },
      { ...parent, body: { ...body, text: "different projection" } },
    ]) {
      expect(() => decodeStoredMessage(other, payload)).toThrow("Message payload does not match its parent");
    }
    const reordered = Object.fromEntries(Object.entries(body).reverse());
    expect(decodeStoredMessage({ ...parent, body: reordered }, payload)).toEqual({ fidelity: "exact", record: original });
  });

  it("refuses malformed, ambiguous and invalid reconstructed payloads without echoing the input", () => {
    const original = chatLine({ choices: [{ label: "甲", recommended: false }] });
    const parent = messageParent({ ...messageView(original), answer: "placeholder" });
    const envelope = JSON.parse(encodeMessagePayload(parent, original));
    const use = (edit: Record<string, unknown>) => decodeStoredMessage(parent, JSON.stringify({ ...envelope, ...edit }));

    expect(() => decodeStoredMessage(parent, "private malformed raw text")).toThrow(/^Invalid message payload$/);
    expect(() => use({ version: 9 })).toThrow("Invalid message payload");
    expect(() => use({ unknown: "extra" })).toThrow("Invalid message payload");
    expect(() => use({ values: [["extension"]] })).toThrow("Invalid message payload");
    expect(() => use({ values: [["id", codecBotId]] })).toThrow("Invalid message payload replacement");
    expect(() => use({ values: [["role", "notice"]] })).toThrow("Invalid message payload replacement");
    expect(() => use({ values: [["extension", 1], ["extension", 2]] })).toThrow("Invalid message payload replacement");
    expect(() => use({ absent: ["text"] })).toThrow("Invalid message payload absence");
    expect(() => use({ absent: ["answer", "answer"] })).toThrow("Invalid message payload absence");
    expect(() => use({ absent: ["no-such-field"] })).toThrow("Invalid message payload absence");
    expect(() => use({ values: [["answer", "also replaced"]] })).toThrow("Invalid message payload absence");
    expect(() => use({ values: [["date", null]] })).toThrow("Invalid reconstructed message record");
  });
});

// Literal payloads: the parent hash is computed here, so a change to `inverse()` cannot hide behind encode/decode symmetry.
const parentHashOf = (view: MessageView) => createHash("sha256").update(canonicalJson([codecBotId, view.id, 7, view])).digest("hex");
const literalPayload = (view: MessageView, rest: Record<string, unknown> = {}) =>
  canonicalJson({ version: 1, parent: parentHashOf(view), ...rest });
function exactRecord(view: MessageView, payload: string): ChatRecord {
  const decoded = decodeStoredMessage(messageParent(view), payload);
  if (decoded.fidelity !== "exact") throw new Error("Expected an exact record");
  return decoded.record;
}

describe("literal v1 payloads", () => {
  it("held answers: a queued view's shown pick, answer and picks are never real without a residual", () => {
    const choices = [{ label: "甲", recommended: false }];
    const held = chatLine({ choices, pendingAnswer: { chosen: 0, to: "目的地" } });
    const view: MessageView = {
      ...messageView(held), queued: true, chosen: 0, answer: "甲", picks: [{ options: [0], other: null, skipped: false }],
    };
    const residual = { values: [["pendingAnswer", { chosen: 0, to: "目的地" }]] };
    expect(encodeMessagePayload(messageParent(view), held)).toBe(literalPayload(view, residual));
    const record = exactRecord(view, literalPayload(view, residual));
    expect(record.pendingAnswer).toStrictEqual({ chosen: 0, to: "目的地" });
    // Same view with no residual at all must not turn the held display into a real answer either.
    for (const decoded of [record, exactRecord(view, literalPayload(view))]) {
      for (const name of ["chosen", "answer", "picks"]) expect(Object.hasOwn(decoded, name), name).toBe(false);
    }
  });

  it("restores every plainly reversible field from a zero-residual payload", () => {
    const choices = [{ label: "甲", recommended: true }, { label: "乙", detail: "細", recommended: false, action: "allowOnce" as const }];
    // Question options carry no `action` or `detail`: savedQuestions normalizes them, which would add a residual.
    const options = [{ label: "是", recommended: true }, { label: "否", recommended: false }];
    const original = chatLine({
      role: "user", date: 1_000, turnID: "turn-1", state: "done", choices, chosen: 1, answer: "乙",
      questions: [{ question: "Q", multiple: false, options }], picks: [{ options: [1] }],
      ignoredAt: "2026-12-01T00:00:00.000Z", notDelivered: "目的地", permissionTool: "Read",
      steps: [{ id: "s1", kind: "message", title: "t", failed: false, done: true, from: "user", at: 5 }],
      interrupted: true, engine: "claude", attachments: [{ url: "https://example.invalid/a.png", kind: "image" }],
      replyTo: "reply-1", replyPreview: "引", reactions: [{ emoji: "👍", actor: "me" }], to: "codex", via: "plugin",
      seenBy: ["claude", "codex"], decisionID: "decision-1", sourceID: codecBotId,
    });
    // `notDelivered` is added by BotRecords' live context, not by messageView.
    const view: MessageView = { ...messageView(original, { expires: 1_000 }), notDelivered: original.notDelivered };
    const payload = literalPayload(view);
    expect(encodeMessagePayload(messageParent(view), original)).toBe(payload);
    expect(canonicalJson(exactRecord(view, payload))).toBe(canonicalJson(JSON.parse(JSON.stringify(original))));
  });

  it("separates absent from explicit null for an open question", () => {
    const open = chatLine({ choices: [{ label: "甲", recommended: false }] });
    const view = messageView(open);
    expect(encodeMessagePayload(messageParent(view), open)).toBe(literalPayload(view));
    expect(Object.keys(exactRecord(view, literalPayload(view))).sort()).toEqual(Object.keys(open).sort());
    const nulls = JSON.parse(JSON.stringify({ ...open, chosen: null, answer: null })) as ChatRecord;
    const residual = { values: [["answer", null], ["chosen", null]] };
    expect(encodeMessagePayload(messageParent(view), nulls)).toBe(literalPayload(view, residual));
    expect(exactRecord(view, literalPayload(view, residual))).toMatchObject({ chosen: null, answer: null });
  });

  it("fails closed on an empty or non-envelope payload; only null or undefined is view-only", () => {
    const view = messageView(chatLine());
    const parent = messageParent(view);
    for (const bad of ["", "null", "[]", "{}", "0", '"x"', '{"version":1}']) {
      expect(() => decodeStoredMessage(parent, bad), bad).toThrow("Invalid message payload");
    }
    expect(() => decodeStoredMessage(parent, JSON.stringify({ version: 1, parent: "0".repeat(64) })))
      .toThrow("Message payload does not match its parent");
    for (const none of [undefined, null]) {
      const decoded = decodeStoredMessage(parent, none);
      expect(decoded.fidelity).toBe("view-only");
      expect(Object.hasOwn(decoded, "record")).toBe(false);
    }
  });

  it("invalidation: the synthesized label is absent and the audit timestamp is a value", () => {
    const invalidated = chatLine({ choices: [{ label: "甲", recommended: false }], questionInvalidatedAt: "2026-12-01T00:00:00.000Z" });
    const view = messageView(invalidated);
    expect(view.answer).toBe(NO_LONGER_NEEDED);
    const residual = { absent: ["answer"], values: [["questionInvalidatedAt", invalidated.questionInvalidatedAt]] };
    expect(encodeMessagePayload(messageParent(view), invalidated)).toBe(literalPayload(view, residual));
    const record = exactRecord(view, literalPayload(view, residual));
    expect(Object.hasOwn(record, "answer")).toBe(false);
    expect(isOpenQuestion(record)).toBe(false);
  });
});

describe("final fitted frame", () => {
  it.each(["message.added", "message.updated"] as const)("restores the source of a size-fitted %s", (kind) => {
    const limit = MESSAGE_TEXT_LIMIT * 4;
    const legalText = maxEscapedText(limit);
    const original = chatLine({
      text: legalText + "私有尾端",
      choices: [{ label: "甲", recommended: false }],
      answer: maxEscapedText(4_000),
      steps: [{ id: "discarded", kind: "text", title: "步驟", done: true, failed: false }],
    });
    const projected = messageView(original);
    expect(projected.text).toBe(legalText);
    expect(projected.text).toHaveLength(limit);
    expect(projected.answer).toHaveLength(4_000);
    const input = { botId: codecBotId, message: projected };
    const session = { local: false };
    const oversized = batch(kind, input);
    expect(Entry.safeParse(oversized.entries[0]).success).toBe(true);
    expect(checkMessage(oversized, "server", session).ok).toBe(true);
    expect(encodeFrame(oversized, "server", session)).toMatchObject({ ok: false, reason: "too-large" });

    const fitted = fitBody(kind, input);
    expect(fitted.dropped).toBe(false);
    expect(fitted.full).toBe(legalText);
    expect(Buffer.byteLength(canonicalJson(fitted.body))).toBeLessThanOrEqual(BODY_BYTES_LIMIT);
    const framed = encodeFrame(batch(kind, fitted.body), "server", session);
    if (!framed.ok) throw new Error("Fitted body did not fit the frame");
    expect(Buffer.byteLength(framed.text)).toBeLessThanOrEqual(FRAME_LIMIT);
    const decoded = decodeFrame(Buffer.from(framed.text), "server", session);
    if (!decoded.ok || decoded.message.t !== "batch") throw new Error("Could not read the fitted batch");
    const stored = MessageView.parse(decoded.message.entries[0].body.message);
    expect(stored.steps).toEqual([]);
    expect(stored.text).toContain("more characters");
    expect(stored.text).not.toContain("私有尾端");
    expect(roundTrip(original, stored).record.text).toBe(original.text);
  });

  it("preserves the existing refusal when a schema-valid view cannot fit by cutting text or steps", () => {
    const { view } = fullChatLine();
    const display = view.displays?.[0];
    if (!display) throw new Error("Expected a display fixture");
    const message = { ...view, displays: [{ ...display, data: maxEscapedText(1_100_000) }] };
    const body = { botId: codecBotId, message };
    expect(Entry.safeParse(batch("message.updated", body).entries[0]).success).toBe(true);
    const fitted = fitBody("message.updated", body);
    expect(fitted.dropped).toBe(true);
    expect(encodeFrame(batch("message.updated", fitted.body), "server", { local: true }))
      .toMatchObject({ ok: false, reason: "too-large" });
  });
});
