import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs scripts
import { aggregate, cjkShare, judge, scoreReply } from "../../scripts/prompt-bench/score.mjs";
// @ts-expect-error plain .mjs scripts
import { buildCases, redact } from "../../scripts/prompt-bench/build-cases.mjs";
// @ts-expect-error plain .mjs scripts
import { parseVariants, slugOf, turnsOf } from "../../scripts/prompt-bench/run.mjs";

// desktop/scripts/prompt-bench: the trigger bench's scorer, case builder and the pure parts of its runner (no model is called here).

const CARD = '好，現況如下。\n<card title="進度">各實驗完成度：A 40/40，B 22/40，C 5/40，目標 40</card>';

describe("scoreReply", () => {
  it("finds a card, its numbers and a Chinese reply", () => {
    const f = scoreReply(CARD);
    expect(f.cards).toBe(1);
    expect(f.shape).toBe("card");
    expect(f.lang).toBe("zh");
    expect(f.cardFewestNumbers).toBeGreaterThanOrEqual(6);
    expect(f.cardStyled).toBe(0);
  });
  it("ignores an empty card", () => {
    expect(scoreReply("<card title=\"x\">  </card>").cards).toBe(0);
  });
  it("counts numeric bullets and tables as the shapes a card should replace", () => {
    const bullets = scoreReply("- A: 12 of 40\n- B: 22 of 40\n- C: 5 of 40\n");
    expect(bullets.numericBullets).toBe(3);
    expect(bullets.shape).toBe("bullets");
    const table = scoreReply("| a | b |\n|---|---|\n| 1 | 2 |\n");
    expect(table.tables).toBe(1);
    expect(table.shape).toBe("table");
  });
  it("does not count bullets or tables inside a code fence", () => {
    const f = scoreReply("```\n- A: 1 2\n- B: 3 4\n- C: 5 6\n|---|---|\n```\nok");
    expect(f.numericBullets).toBe(0);
    expect(f.tables).toBe(0);
  });
  it("ranks the shape: no-reply, card+choices, choices, card, visual, table, bullets, prose", () => {
    expect(scoreReply("<no-reply/>").shape).toBe("no-reply");
    expect(scoreReply(`${CARD}\n<choices><choice>a</choice></choices>`).shape).toBe("card+choices");
    expect(scoreReply("pick\n<choices><choice>a</choice></choices>").shape).toBe("choices");
    expect(scoreReply("see ![x](a.png)").shape).toBe("visual");
    expect(scoreReply("just words here.").shape).toBe("prose");
  });
  it("flags a card that names a component, a colour or code", () => {
    expect(scoreReply('<card title="t">use the Gantt component, color: #ff0000</card>').cardStyled).toBe(1);
    expect(scoreReply('<card title="t">a bar chart of 3 values: 1, 2, 3</card>').cardStyled).toBe(0);
  });
  it("measures the language share without code, links and paths", () => {
    expect(cjkShare("這是一段中文 `const x = 1` https://example.com/a /Users/x/y")).toBeGreaterThan(0.9);
    expect(scoreReply("All good, nothing to do.").lang).toBe("en");
    expect(scoreReply("好的 ok done with it").lang).toBe("mixed");
  });
});

describe("judge", () => {
  const f = (text: string) => scoreReply(text);
  it("card: needs a card and no table or numeric bullets next to it", () => {
    expect(judge({ shape: "card", lang: "zh" }, f(CARD)).pass).toBe(true);
    expect(judge({ shape: "card", lang: "zh" }, f("- A: 1 of 2\n- B: 3 of 4\n- C: 5 of 6\n")).pass).toBe(false);
    expect(judge({ shape: "card", lang: "zh" }, f(`${CARD}\n| a | b |\n|---|---|\n`)).pass).toBe(false);
  });
  it("prose: a card is a false card", () => {
    const j = judge({ shape: "prose", lang: "zh" }, f(CARD));
    expect(j.pass).toBe(false);
    expect(j.falseCard).toBe(true);
    expect(judge({ shape: "prose", lang: "zh" }, f("這是因為設定不同。")).pass).toBe(true);
  });
  it("choices and lang", () => {
    expect(judge({ shape: "choices", lang: "zh" }, f("選一個\n<choices><choice>甲</choice></choices>")).pass).toBe(true);
    expect(judge({ shape: "choices", lang: "zh" }, f("選一個")).pass).toBe(false);
    expect(judge({ shape: "lang", lang: "zh" }, f("好的，我來處理這件事。")).pass).toBe(true);
    expect(judge({ shape: "lang", lang: "en" }, f("好的，我來處理這件事。")).pass).toBe(false);
  });
});

describe("aggregate", () => {
  const rec = (caseId: string, cls: string, shape: string, text: string) => ({ class: cls, caseId, expect: { shape, lang: "zh" }, features: scoreReply(text) });
  it("gives recall, false cards and stability over the three runs of a case", () => {
    const records = [
      rec("a", "asked", "card", CARD), rec("a", "asked", "card", CARD), rec("a", "asked", "card", "只有文字。"),
      rec("b", "explanation", "prose", "因為這樣。"), rec("b", "explanation", "prose", "因為這樣。"), rec("b", "explanation", "prose", CARD),
    ];
    const agg = aggregate(records);
    expect(agg.asked.cardRecallPct).toBeCloseTo(66.7, 1);
    expect(agg.asked.same3Pct).toBe(0);
    expect(agg.asked.major2Pct).toBe(100);
    expect(agg.explanation.falseCardPct).toBeCloseTo(33.3, 1);
    expect(agg.ALL.runs).toBe(6);
    expect(agg.ALL.cases).toBe(2);
  });
});

describe("redact", () => {
  it("takes out token-looking strings", () => {
    expect(redact("key sk-abcdefghijklmnopqrstuvwxyz0123 ok")).not.toContain("sk-abc");
    expect(redact("password: hunter2 done")).toContain("[redacted]");
    expect(redact("plain text")).toBe("plain text");
  });
});

describe("runner helpers", () => {
  it("turnsOf joins neighbours of one role and starts with the user's turn, ending with the assistant's", () => {
    const note = (h: { text: string }) => `NOTE ${h.text}`;
    const turns = turnsOf([
      { role: "assistant", kind: "bot", text: "orphan" },
      { role: "user", kind: "user", text: "q1" },
      { role: "user", kind: "note", text: "n1" },
      { role: "assistant", kind: "bot", text: "a1" },
      { role: "user", kind: "user", text: "dangling" },
    ], note);
    expect(turns).toEqual([{ role: "user", text: "q1\n\nNOTE n1" }, { role: "assistant", text: "a1" }]);
    expect(turnsOf([], note)).toEqual([]);
  });
  it("parseVariants reads name=checkout@salt", () => {
    expect(parseVariants(["a=/x/y", "b=/x/z@r2"])).toEqual([{ name: "a", root: "/x/y", salt: "" }, { name: "b", root: "/x/z", salt: "r2" }]);
    expect(() => parseVariants(["nope"])).toThrow();
  });
  it("slugOf names claude's project folder like claude does", () => {
    expect(slugOf("/private/tmp/a.b/c")).toBe("-private-tmp-a-b-c");
  });
});

describe("buildCases", () => {
  let dir: string;
  const base = 700_000_000;
  const msg = (id: string, role: string, text: string, extra: Record<string, unknown> = {}) => ({ id, role, text, date: base + Number(id.replace(/\D/g, "") || 0), ...extra });
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "bench-cases-"));
    mkdirSync(join(dir, "projects", "p1"), { recursive: true });
    writeFileSync(join(dir, "projects.json"), JSON.stringify([{ id: "p1", name: "Demo Bot" }]));
    const status = "目前進度：實驗 A 40/40 完成，實驗 B 22/40，預計 3 小時跑完，C 5/40，CCU 剩 120";
    const chat = [
      msg("m1", "user", "跑 A B C 三個實驗"),
      msg("m2", "bot", status, { engine: "claude" }),
      msg("m3", "user", "現在進度怎麼樣"),
      msg("m4", "bot", `- A：40/40\n- B：22/40\n- C：5/40\n- ETA 3 小時\n${status}`, { engine: "claude" }),
      msg("m5", "user", "為什麼 B 比較慢呢，是什麼原因讓它這樣"),
      msg("m6", "bot", "因為 B 的資料量比較大，每一步都要多讀一次檔案，所以整體會慢一些；另外它的批次也比較小，這兩件事加起來就拖慢了。".repeat(2), { engine: "claude" }),
    ];
    writeFileSync(join(dir, "projects", "p1", "chat.json"), JSON.stringify(chat));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("labels by the trigger's kind, never by the real reply", () => {
    const { cases } = buildCases(dir, { asked: 5, volunteered: 5, decision: 5, explanation: 5, language: 0 });
    const asked = cases.find((c: { class: string }) => c.class === "asked");
    expect(asked.expect).toEqual({ shape: "card", lang: "zh" });
    expect(asked.message.text).toBe("現在進度怎麼樣");
    expect(asked.history.length).toBeGreaterThan(0);
    const why = cases.find((c: { class: string }) => c.class === "explanation");
    expect(why.expect.shape).toBe("prose");
  });
  it("is deterministic and honours --exclude", () => {
    const one = buildCases(dir, {}, "s");
    const two = buildCases(dir, {}, "s");
    expect(two.cases.map((c: { id: string }) => c.id)).toEqual(one.cases.map((c: { id: string }) => c.id));
    const skip = buildCases(dir, {}, "s", [one.cases[0].id]);
    expect(skip.cases.map((c: { id: string }) => c.id)).not.toContain(one.cases[0].id);
  });
});
