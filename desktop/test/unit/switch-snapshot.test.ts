// Switching bots takes a `chat.snapshot` each time (investigation .bot/artifacts/switch-jank-2026-11-19.md):
// the snapshot must stay small (a worker row's prompt is a short preview, the component templates travel only when
// their version changed) and `encodeResFrames` must serialise a big answer once.
import { describe, expect, it, vi } from "vitest";
import { checkMessage, encodeFrame, encodeResFrames, RES_PART_CHARS, RES_PARTS_MAX, type MessageOf, type SessionKind } from "../../src/protocol";
import { SubagentBook, type SubagentRecord } from "../../src/core/subagents";
import { rowPromptPreview, SUBAGENT_ROW_PROMPT_CHARS, SubagentRowView } from "../../src/contract";
import { WorkspaceStore } from "../../src/renderer/store";
import type { ResultOf } from "../../src/contract";

const LOCAL = { local: true } as unknown as SessionKind;

/** `encodeResFrames` as it was before (serialises the whole answer twice), the reference for byte identity. */
function legacyEncodeResFrames(message: MessageOf<"res">, sender: "server", session: SessionKind) {
  const whole = encodeFrame(message, sender, session);
  if (whole.ok) return { ok: true as const, texts: [whole.text] };
  if (whole.reason !== "too-large") return whole;
  const checked = checkMessage(message, sender, session);
  if (!checked.ok) return { ok: false as const, reason: checked.reason, detail: checked.detail };
  const text = JSON.stringify(checked.message);
  const n = Math.ceil(text.length / RES_PART_CHARS);
  if (n > RES_PARTS_MAX) return { ok: false as const, reason: "too-large" as const, detail: `a res is at most ${RES_PARTS_MAX} parts of ${RES_PART_CHARS} characters (this one is ${text.length})` };
  const texts: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const part = encodeFrame({ t: "res.part", req: message.req, i, n, text: text.slice(i * RES_PART_CHARS, (i + 1) * RES_PART_CHARS) }, sender, session);
    if (!part.ok) return part;
    texts.push(part.text);
  }
  return { ok: true as const, texts };
}

const res = (result: unknown, extra: Record<string, unknown> = {}): MessageOf<"res"> => ({ t: "res", req: "r1", ok: true, result, ...extra } as MessageOf<"res">);

describe("encodeResFrames (F6)", () => {
  const cases: Record<string, MessageOf<"res">> = {
    "a small answer": res({ x: 1 }),
    "a snapshot-sized answer (about 2.5 MB)": res({ bots: Array.from({ length: 900 }, (_, i) => ({ id: `b${i}`, prompt: "p".repeat(900) + i })), templates: { a: "<div>\"quoted\"\n</div>".repeat(60_000) } }),
    "CJK, emoji and escapes across part borders": res({ text: "網頁預覽卡片🙂\n\"\\\u0001".repeat(RES_PART_CHARS) }),
    "exactly one part over a frame": res({ text: "x".repeat(1_048_000) }),
    "200,000 ASCII characters (one frame although it is over a third of the limit in characters)": res({ text: "x".repeat(200_000) }),
    "100,000 CJK characters (under the limit in characters, over it in bytes)": res({ text: "網".repeat(100_000) }),
    "an error answer": { t: "res", req: "r1", ok: false, error: { code: "not_found", message: "no" } } as unknown as MessageOf<"res">,
  };
  for (const [name, message] of Object.entries(cases)) {
    it(`is byte-identical to the two-pass encoding for ${name}`, () => {
      expect(encodeResFrames(message, "server", LOCAL)).toEqual(legacyEncodeResFrames(message, "server", LOCAL));
    });
  }

  it("sends what fits a frame in bytes as the one frame, and what does not as parts, whatever its length in characters", () => {
    const ascii = encodeResFrames(res({ text: "x".repeat(200_000) }), "server", LOCAL);
    expect(ascii.ok && ascii.texts.length).toBe(1);
    const cjk = encodeResFrames(res({ text: "網".repeat(100_000) }), "server", LOCAL);
    expect(cjk.ok && cjk.texts.length).toBeGreaterThan(1);
  });

  it("refuses a binary frame's type and a value that cannot be written as JSON the way the two-pass encoding did", () => {
    const chunk = { t: "content.chunk", req: "r1", offset: 0, bytes: new Uint8Array(4) } as unknown as MessageOf<"res">;
    expect(encodeResFrames(chunk, "server", LOCAL)).toEqual(legacyEncodeResFrames(chunk, "server", LOCAL));
    expect(encodeResFrames(chunk, "server", LOCAL)).toMatchObject({ ok: false, reason: "malformed" });
    const big = res({ n: 1n });
    expect(encodeResFrames(big, "server", LOCAL)).toEqual(legacyEncodeResFrames(big, "server", LOCAL));
    expect(encodeResFrames(big, "server", LOCAL)).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("refuses what the two-pass encoding refused, with the same reason and words", () => {
    const tooBig = res({ text: "x".repeat(RES_PART_CHARS * RES_PARTS_MAX + 5) });
    expect(encodeResFrames(tooBig, "server", LOCAL)).toEqual(legacyEncodeResFrames(tooBig, "server", LOCAL));
    expect(encodeResFrames(tooBig, "server", LOCAL)).toMatchObject({ ok: false, reason: "too-large" });
    const notRes = { t: "res", req: "r1" } as unknown as MessageOf<"res">;
    expect(encodeResFrames(notRes, "server", LOCAL)).toEqual(legacyEncodeResFrames(notRes, "server", LOCAL));
    // A client may not send a res.
    expect(encodeResFrames(res({ x: 1 }), "client" as never, LOCAL)).toMatchObject({ ok: false });
  });

  it("serialises a big answer once (it used to serialise it twice, over a frame)", () => {
    const big = res({ text: "y".repeat(3 * RES_PART_CHARS) });
    const real = JSON.stringify;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: unknown[]) => real(value, ...(rest as [never, never]))) as typeof JSON.stringify);
    try {
      const out = encodeResFrames(big, "server", LOCAL);
      expect(out.ok).toBe(true);
      const wholes = spy.mock.calls.filter(([value]) => (value as { t?: string } | null)?.t === "res");
      expect(wholes).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });
});

const record = (i: number, prompt: string): SubagentRecord => ({ id: `w${i}`, description: `Worker ${i}`, type: "codex", prompt, status: "completed", background: true, startedAt: 0, endedAt: 5, steps: [] });

describe("worker rows in a snapshot (F1a)", () => {
  it("keep a short prompt preview: the tooltip and the first-line note, never the whole brief", () => {
    expect(SUBAGENT_ROW_PROMPT_CHARS).toBe(200);
    const brief = "Read docs/code-standards.md first. ".repeat(60);
    const rows = new SubagentBook([record(1, brief)]).rows("claude");
    expect(rows[0]!.prompt).toBe(brief.slice(0, 200));
    expect(SubagentRowView.safeParse({ ...rows[0] }).success).toBe(true);
    expect(rowPromptPreview("short")).toBe("short");
    expect(rowPromptPreview(brief)).toHaveLength(200);
  });

  it("hold a realistic workspace under budget: 915 rows of 860-character prompts weigh under 400 KB (the same rows with whole prompts weigh about 960 KB)", () => {
    const records = Array.from({ length: 915 }, (_, i) => record(i, `Task ${i}: ` + "implement the change and run the related tests. ".repeat(19)));
    const rows = new SubagentBook(records).rows("claude");
    const bytes = Buffer.byteLength(JSON.stringify(rows));
    expect(bytes).toBeLessThan(400_000);
  });
});

/** A snapshot answer the way the server gives it. */
const snap = (components: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  epoch: "e", seq: 1, bots: [], imported: null, chat: null, components, plugins: null, waiting: { items: [], doing: {} }, ...extra,
}) as unknown as ResultOf<"chat.snapshot">;
const tpl = (name: string) => ({ template: `<div>${name}</div>`, version: 0, updated: false, sizes: [], icon: null, title: null });

describe("the renderer store and the component list (F1a)", () => {
  it("asks with the version it holds, keeps its components when the server says they are unchanged, and takes them again after a library event", async () => {
    const asked: (string | undefined)[] = [];
    const answers = [
      snap({ a: tpl("a") }, { componentsStamp: "e:1" }),
      snap({}, { componentsStamp: "e:1", componentsUnchanged: true }),
      snap({ a: tpl("a"), b: tpl("b") }, { componentsStamp: "e:2" }),
    ];
    const store = new WorkspaceStore((async (_bot?: string, have?: string) => { asked.push(have); return answers.shift()!; }) as never);
    await store.resync();
    expect(Object.keys(store.getView().components)).toEqual(["a"]);
    const held = store.getView().components;
    await store.resync();
    expect(asked).toEqual([undefined, "e:1"]);
    expect(store.getView().components).toBe(held);
    // A library event: the version it holds is no longer trusted, so the next snapshot brings the whole list.
    store.receive({ v: 10, epoch: "e", seq: 2, event: { type: "components.updated", components: { a: tpl("a2") } } } as never);
    await store.resync();
    expect(asked[2]).toBeUndefined();
    expect(Object.keys(store.getView().components).sort()).toEqual(["a", "b"]);
  });

  it("never shows an empty list for an answer that leaves it out: it keeps the list shown, distrusts the version and asks again without it", async () => {
    const asked: (string | undefined)[] = [];
    const answers = [
      snap({ a: tpl("a") }, { componentsStamp: "e:1" }),
      // Left out although the version asked about is another one (it should not happen).
      snap({}, { componentsStamp: "e:7", componentsUnchanged: true }),
      snap({ a: tpl("a"), b: tpl("b") }, { componentsStamp: "e:7" }),
    ];
    const store = new WorkspaceStore((async (_bot?: string, have?: string) => { asked.push(have); return answers.shift()!; }) as never);
    await store.resync();
    await store.resync();
    expect(asked).toEqual([undefined, "e:1", undefined]);
    expect(Object.keys(store.getView().components).sort()).toEqual(["a", "b"]);
    // And a first snapshot that says "unchanged" has no list to keep: it is asked again whole.
    const first = [snap({}, { componentsStamp: "e:7", componentsUnchanged: true }), snap({ a: tpl("a") }, { componentsStamp: "e:7" })];
    const fresh = new WorkspaceStore((async () => first.shift()!) as never);
    await fresh.resync();
    expect(Object.keys(fresh.getView().components)).toEqual(["a"]);
  });
});
