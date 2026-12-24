import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs scripts
import { aggregate, cjkShare, judge, scoreReply } from "../../../bench/prompt/score.mjs";
// @ts-expect-error plain .mjs scripts
import { buildCases, redact } from "../../../bench/prompt/build-cases.mjs";
// @ts-expect-error plain .mjs scripts
import { TOOLS_NOTE, claude, costOf, lostCostOf, mayStart, parseResult, parseVariants, renderCallsOf, saidOf, slugOf, turnsOf } from "../../../bench/prompt/run.mjs";
// @ts-expect-error plain .mjs scripts
import { answer as stubAnswer } from "../../../bench/prompt/html-stub.mjs";
// @ts-expect-error plain .mjs scripts
import { DATA_DIR, assertPrivate } from "../../../bench/prompt/private.mjs";

// bench/prompt: the trigger bench's scorer, case builder and the pure parts of its runner (no model is called here).

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const BENCH = join(REPO, "bench", "prompt");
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
  it("reads tags the way the app does: outside code, case-sensitive, an empty choices block leaves no buttons", () => {
    // reply.ts takes <card> and <choices> from the text outside code only, and is case-sensitive.
    expect(scoreReply('see `<card title="x">12 34</card>` for the syntax').cards).toBe(0);
    expect(scoreReply('```\n<card title="x">12 34</card>\n<choices><choice>a</choice></choices>\n```').cards).toBe(0);
    expect(scoreReply('```\n<choices><choice>a</choice></choices>\n```').choices).toBe(0);
    expect(scoreReply('~~~\n<card title="x">12 34</card>\n~~~').cards).toBe(0);
    expect(scoreReply('<CARD title="x">12 34</CARD>').cards).toBe(0);
    expect(scoreReply("<choices>  </choices>").choices).toBe(0);
    expect(scoreReply("<choices-x><choice>a</choice></choices-x></choices>").choices).toBe(0);
    expect(scoreReply("<card-x>12 34</card-x></card>").cards).toBe(0);
    expect(scoreReply('<card title="x">12 34</card>\n<card title="y">5 6</card>').cards).toBe(2);
    // what a card's text may not hold is read from cards outside code only, and a <show> in code is no display
    const inCode = scoreReply('```\n<card title="x">color: #ff0000 component</card>\n```');
    expect(inCode.cardStyled).toBe(0);
    expect(inCode.cardFewestNumbers).toBeNull();
    expect(scoreReply('`<show a="1">x</show>`').shows).toBe(0);
    expect(scoreReply('<show a="1">x</show>').shows).toBe(1);
    // an unclosed fence runs to the end of the text, as in the app
    expect(scoreReply('```\n<card title="x">12 34</card>').cards).toBe(0);
    // a card after a closed fence still counts
    expect(scoreReply('```\ncode\n```\n<card title="x">12 34</card>').cards).toBe(1);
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
  it("visual: an html_render card (a standalone <render> line, or a call) and no Markdown table; plain: no card at all", () => {
    const card = '耗時如下：\n\n<render id="ab12"/>\n\n只有預覽要幾秒。';
    const table = "| 工具 | 秒 |\n|---|---|\n| a | 1 |\n";
    expect(f(card)).toMatchObject({ renders: 1, shape: "visual" });
    expect(f('in text <render id="ab12"/> is not a line')).toMatchObject({ renders: 0 });
    expect(f('```\n<render id="ab12"/>\n```')).toMatchObject({ renders: 0 });
    expect(judge({ shape: "visual", lang: "zh" }, f(card)).pass).toBe(true);
    expect(judge({ shape: "visual", lang: "zh" }, f(`${card}\n${table}`)).pass).toBe(false);
    expect(judge({ shape: "visual", lang: "zh" }, f(table)).pass).toBe(false);
    expect(judge({ shape: "visual", lang: "zh" }, { ...f("看上面的圖。"), renderCalls: 1 }).pass).toBe(true); // shown above the reply
    expect(judge({ shape: "plain", lang: "zh" }, f(table)).pass).toBe(true);
    expect(judge({ shape: "plain", lang: "zh" }, f("沒什麼差別。")).pass).toBe(true);
    expect(judge({ shape: "plain", lang: "zh" }, f(card)).pass).toBe(false);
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
  it("leaves a pseudo tool call outside every rate and counts it on its own", () => {
    const call = '\n<invoke name="Read">\n<parameter name="file_path">/x/.bot/memory.md</parameter>\n</invoke>';
    expect(scoreReply(call)).toMatchObject({ toolAttempt: true, shape: "tool-attempt" });
    expect(scoreReply("`<invoke>` is how a call is written").toolAttempt).toBe(false); // in code it is only text
    expect(scoreReply("<function_calls>\n<invoke name=\"Bash\">").toolAttempt).toBe(true);
    for (const made of ["<invoke_tool>\n<invoke name=\"Read\">", "<invoke:Bash\nls</invoke>", "<tool_use>\n<parameter name=\"name\">Read</parameter>", "我先看一下。\n<invoke/>"]) expect(scoreReply(made).toolAttempt, made).toBe(true); // haiku spells it many ways
    const agg = aggregate([rec("a", "asked", "card", CARD), rec("a", "asked", "card", call), rec("a", "asked", "card", "只有文字。"), rec("c", "volunteered", "card", call)]);
    expect(agg.asked).toMatchObject({ runs: 2, toolAttempts: 1, cardRecallPct: 50 }); // 1 of the 2 answers, not 1 of 3
    expect(agg.ALL).toMatchObject({ runs: 2, toolAttempts: 2 });
    expect(agg.volunteered).toMatchObject({ runs: 0, toolAttempts: 1 });
  });
});

describe("redact", () => {
  it("takes out the secret forms a chat holds: keys, bearer headers, JWTs, key=value in JSON, private keys, cloud ids", () => {
    const secrets = [
      "sk-ant-api03-abcdefghijklmnopqrstuvwx", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwx",
      "xoxb-1234567890-abcdefghijklmnop", "AKIAIOSFODNN7EXAMPLE", "AIzaSyA-abcdefghijklmnopqrstuvwxyz0123456",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
      "0123456789abcdef0123456789abcdef01234567",
    ];
    for (const secret of secrets) expect(redact(`here ${secret} there`), secret).not.toContain(secret.slice(4, 20));
    expect(redact("Authorization: Bearer abcdefghijklmnop1234")).not.toContain("abcdefghijklmnop1234");
    expect(redact('{"token": "abc123def456", "api_key":"zzz999"}')).not.toMatch(/abc123def456|zzz999/);
    expect(redact("password = hunter2")).not.toContain("hunter2");
    expect(redact("the token is s3cr3tvalue now")).not.toContain("s3cr3tvalue");
    expect(redact("-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\nxyz\n-----END RSA PRIVATE KEY-----\nafter")).toBe("[redacted]\nafter");
    expect(redact("-----BEGIN PRIVATE KEY-----\nMIIEabc cut off")).toBe("[redacted]");
    expect(redact("the tokenizer split 12 tokens")).toBe("the tokenizer split 12 tokens");
  });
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
    expect(parseVariants(["a=/x/y", "b=/x/z@r2"])).toEqual([{ name: "a", root: "/x/y", salt: "", layout: null }, { name: "b", root: "/x/z", salt: "r2", layout: null }]);
    // The prompt layout of a variant (prompt architecture M4): the same checkout can be asked for v2.
    expect(parseVariants(["v2=/x/y+v2", "v2s=/x/y+v2@r2", "old=/x/y+legacy"])).toEqual([{ name: "v2", root: "/x/y", salt: "", layout: "v2" }, { name: "v2s", root: "/x/y", salt: "r2", layout: "v2" }, { name: "old", root: "/x/y", salt: "", layout: "legacy" }]);
    expect(() => parseVariants(["nope"])).toThrow();
  });
  it("slugOf names claude's project folder like claude does", () => {
    expect(slugOf("/private/tmp/a.b/c")).toBe("-private-tmp-a-b-c");
  });
});

describe("a call of claude: stream, stall, cost", () => {
  const event = (o: object) => JSON.stringify(o);
  const stream = [event({ type: "system", subtype: "init" }), event({ type: "stream_event", event: { type: "message_start" } }), event({ type: "result", result: "<card title=\"t\">1 2 3</card>", total_cost_usd: 0.02, is_error: false })].join("\n");
  it("reads the last result event of a stream, or the one object of a plain reply, and nothing from a stream that never finished", () => {
    expect(parseResult(stream)).toMatchObject({ result: expect.stringContaining("<card"), total_cost_usd: 0.02 });
    expect(parseResult(`${stream}\n${event({ type: "result", result: "later", total_cost_usd: 0.03 })}\n{"type":"stream_ev`)).toMatchObject({ result: "later" }); // the last one wins, a cut line is skipped
    expect(parseResult('{"result":"plain","total_cost_usd":1}')).toMatchObject({ result: "plain" });
    expect(parseResult([event({ type: "system", subtype: "init" }), event({ type: "stream_event" })].join("\n"))).toBeNull(); // a stalled stream has no result
    expect(parseResult("")).toBeNull();
  });
  it("counts the html_render calls of the assistant's messages once each, not their streamed partials", () => {
    const use = (name: string) => event({ type: "assistant", message: { content: [{ type: "tool_use", name }] } });
    const partial = event({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "mcp__botling__html_render" } } });
    expect(renderCallsOf([partial, use("mcp__botling__html_preview"), partial, use("mcp__botling__html_render"), use("html_render"), '{"type":"assis'].join("\n"))).toBe(2);
    expect(renderCallsOf(stream)).toBe(0);
  });
  it("the html stand-in serves the tools it is given and answers a render with the id the reply places", () => {
    const tools = [{ name: "html_render", description: "d", inputSchema: { type: "object" } }];
    expect(stubAnswer(tools, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }).result.capabilities).toEqual({ tools: {} });
    expect(stubAnswer(tools, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(stubAnswer(tools, { jsonrpc: "2.0", id: 2, method: "tools/list" }).result.tools).toEqual(tools);
    const previewed = JSON.parse(stubAnswer(tools, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "html_preview", arguments: { html: "<p>1</p>" } } }).result.content[0].text);
    expect(previewed.preview).toMatch(/^pv-/);
    const rendered = JSON.parse(stubAnswer(tools, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "html_render", arguments: { requestId: "r1", title: "t" } } }).result.content[0].text);
    expect(rendered.message).toContain(`<render id="${rendered.id}"/>`);
    expect(stubAnswer(tools, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "Bash" } }).error.code).toBe(-32601);
  });
  it("counts a killed call at the mean of the finished ones, and at a guess by model before three have finished", () => {
    expect(lostCostOf([0.01, 0.02, 0.03], "opus")).toBeCloseTo(0.02, 10);
    expect(lostCostOf([0.01, 0.02], "opus")).toBe(0.08);
    expect(lostCostOf([], "claude-haiku-5-5")).toBe(0.01);
    expect(lostCostOf([Number.NaN, -1, 0.02, 0.04, 0.06], "haiku")).toBeCloseTo(0.04, 10); // a number that is not a cost is not in the mean
    expect(costOf(null, 0.013)).toBe(0.013);
    expect(costOf({ total_cost_usd: 0.002 }, 0.5)).toBe(0.002);
  });
  describe("with a stand-in", () => {
    let dir: string, bin: string, path: string | undefined;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "bench-claude-"));
      bin = join(dir, "bin"); mkdirSync(bin);
      // a stand-in that says its first line and then, per BENCH_MODE: finishes, goes quiet for good, or keeps streaming for longer than the total limit
      writeFileSync(join(bin, "claude"), ["#!/bin/sh", `echo '${event({ type: "system", subtype: "init" })}'`,
        'case "$BENCH_MODE" in',
        `  quiet) exec sleep 30 ;;`,
        `  chatty) i=0; while [ $i -lt 30 ]; do echo '{"type":"stream_event"}'; sleep 0.2; i=$((i+1)); done ;;`,
        `  slow) sleep 1.2; echo '${event({ type: "result", result: "late", total_cost_usd: 0.02 })}' ;;`,
        `  *) echo '${event({ type: "result", result: "done", total_cost_usd: 0.02 })}' ;;`,
        "esac", ""].join("\n"));
      chmodSync(join(bin, "claude"), 0o755);
      path = process.env.PATH; process.env.PATH = `${bin}:${path}`;
    });
    afterAll(() => { process.env.PATH = path; rmSync(dir, { recursive: true, force: true }); });
    const call = (mode: string, idleMs: number, totalMs: number) => { process.env.BENCH_MODE = mode; return claude([], dir, { idleMs, totalMs }); };
    it("lets a call that finishes through", async () => {
      const r = await call("done", 5000, 20000);
      expect(r.ok).toBe(true);
      expect(parseResult(r.out)).toMatchObject({ result: "done" });
    });
    it("kills a stream that goes quiet, at the idle limit and not at the total one", async () => {
      const t0 = Date.now();
      const r = await call("quiet", 700, 20000);
      expect(r).toMatchObject({ ok: false, error: "idle for 0.7s" });
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(parseResult(r.out)).toBeNull();
    });
    it("does not kill a call that is slow but streaming (every token resets the idle clock), and stops one that never ends at the total limit", async () => {
      expect((await call("slow", 3000, 20000)).ok).toBe(true); // 1.2 s of nothing is inside a 3 s idle limit
      expect(await call("chatty", 1000, 1500)).toMatchObject({ ok: false, error: "timeout after 1.5s" }); // chatty streams 6 s: idle never fires, the total does
    });
  });
});

describe("the ledger guard", () => {
  const ok = { spent: 10, inflight: 2, maxCost: 0.1, budget: 50 };
  it("lets a call start while spend, the calls in flight and this one (each at 1.5 times the dearest) fit the budget", () => {
    expect(mayStart(ok)).toBe(true);
    expect(mayStart({ spent: 0.5, inflight: 1, maxCost: 0.5, budget: 2 })).toBe(true); // 0.5 + 2 * 0.75 is exactly the budget
    expect(mayStart({ spent: 0.5, inflight: 1, maxCost: 0.5, budget: 1.99 })).toBe(false);
  });
  it("refuses when they would pass it, counting every call in flight", () => {
    expect(mayStart({ ...ok, spent: 49.6 })).toBe(false); // 49.6 + 3 * 0.15 > 50
    expect(mayStart({ ...ok, spent: 49.5 })).toBe(true); // 49.5 + 3 * 0.15 <= 50
    expect(mayStart({ ...ok, spent: 49.5, inflight: 0 })).toBe(true);
    expect(mayStart({ ...ok, spent: 49.5, inflight: 3 })).toBe(false); // 49.5 + 4 * 0.15 > 50: the calls in flight count
    expect(mayStart({ ...ok, maxCost: 20 })).toBe(false); // the dearest call so far sets the reserve
    expect(mayStart({ ...ok, budget: 0 })).toBe(false);
  });
  it("fails closed on a number that is not a finite, non-negative number", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, undefined, "5"]) {
      expect(mayStart({ ...ok, spent: bad }), `spent ${bad}`).toBe(false);
      expect(mayStart({ ...ok, inflight: bad }), `inflight ${bad}`).toBe(false);
      expect(mayStart({ ...ok, maxCost: bad }), `maxCost ${bad}`).toBe(false);
    }
    expect(mayStart({ ...ok, budget: Number("abc") })).toBe(false); // --budget abc
    expect(mayStart({ ...ok, budget: Number.POSITIVE_INFINITY })).toBe(false);
    expect(mayStart({ ...ok, budget: undefined })).toBe(false);
  });
  it("counts a call as the cost it reported, and as a lost call when the cost is missing or not a number", () => {
    expect(costOf({ total_cost_usd: 0.042 })).toBe(0.042);
    expect(costOf({ total_cost_usd: 0 })).toBe(0);
    for (const bad of [undefined, null, "0.04", Number.NaN, -3, {}]) expect(costOf({ total_cost_usd: bad }), String(bad)).toBe(0.08);
    expect(costOf(null)).toBe(0.08);
  });
});

describe("the runner, with a stand-in for claude", () => {
  let dir: string, bin: string, data: string, cases: string;
  const run = (out: string, ...extra: string[]) => spawnSync(process.execPath, [join(BENCH, "run.mjs"), "--cases", cases, "--out", out, "--data", data, "--variant", `live=${REPO}`, "--runs", "1", "--concurrency", "1", ...extra], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "bench-run-"));
    bin = join(dir, "bin"); data = join(dir, "data"); cases = join(dir, "cases.json");
    mkdirSync(bin); mkdirSync(data);
    writeFileSync(join(data, "projects.json"), "[]");
    // The stand-in answers with a result that costs 1.0, or with an error that costs 0.5 when BENCH_FAIL is set.
    writeFileSync(join(bin, "claude"), [
      "#!/bin/sh",
      'if [ -n "$BENCH_FAIL" ]; then',
      `  echo '{"is_error":true,"subtype":"error","total_cost_usd":0.5,"result":"x"}'; exit 0`,
      "fi",
      `echo '{"result":"<card title=\\"t\\">1 2 3</card>","total_cost_usd":1.0,"is_error":false}'`,
      "",
    ].join("\n"));
    chmodSync(join(bin, "claude"), 0o755);
    const one = (n: number) => ({ id: `c${n}`, class: "asked", botId: "main", bot: "Main bot", expect: { shape: "card", lang: "en" }, history: [], message: { kind: "user", text: `status ${n}` } });
    writeFileSync(cases, JSON.stringify({ cases: [1, 2, 3, 4, 5, 6].map(one) }));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("stops before the call that could pass the budget, and writes the ledger", () => {
    const out = join(dir, "run-budget");
    const r = run(out, "--budget", "3");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("budget: stopping");
    expect(lines(join(out, "samples.jsonl"))).toHaveLength(2); // 0 + 0.09 ok, 1 + 1.5 ok, 2 + 1.5 > 3
    const ledger = JSON.parse(readFileSync(join(out, "ledger.json"), "utf8"));
    expect(ledger).toMatchObject({ budget: 3, spent: 2, stopped: true });
    // a rerun counts what the first one spent: only the one call that still fits starts
    const again = run(out, "--budget", "3");
    expect(again.status, again.stderr).toBe(0);
    expect(lines(join(out, "samples.jsonl"))).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(out, "ledger.json"), "utf8")).spent).toBe(2);
  }, 120_000);
  it("starts nothing when the budget is not a number", () => {
    const out = join(dir, "run-nan");
    const r = run(out, "--budget", "abc");
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(out, "samples.jsonl"))).toBe(false);
    expect(JSON.parse(readFileSync(join(out, "ledger.json"), "utf8")).stopped).toBe(true);
  }, 120_000);
  it("keeps what a failed call cost, so a rerun counts it", () => {
    const out = join(dir, "run-failed");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BENCH_FAIL: "1" };
    const first = spawnSync(process.execPath, [join(BENCH, "run.mjs"), "--cases", cases, "--out", out, "--data", data, "--variant", `live=${REPO}`, "--runs", "1", "--concurrency", "1", "--attempts", "2", "--limit", "1", "--budget", "50"], { encoding: "utf8", env });
    expect(first.status, first.stderr).toBe(0);
    const [sample] = lines(join(out, "samples.jsonl"));
    expect(sample).toMatchObject({ ok: false, cost: 0, lostEstimate: 1 }); // two failed tries at 0.5
    expect(JSON.parse(readFileSync(join(out, "ledger.json"), "utf8")).spent).toBe(1);
    const again = run(out, "--limit", "1", "--budget", "50");
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "ledger.json"), "utf8")).spent).toBe(1); // the failed call is skipped, its cost still counted
  }, 120_000);
  it("kills a stalled stream at the idle limit, counts it at the model's guess, and records the model", () => {
    const out = join(dir, "run-stall");
    const stall = join(dir, "bin-stall"); mkdirSync(stall);
    writeFileSync(join(stall, "claude"), ["#!/bin/sh", `echo '{"type":"system","subtype":"init"}'`, 'if [ -n "$BENCH_STALL" ]; then exec sleep 20; fi',
      `echo '{"type":"result","result":"<card title=\\"t\\">1 2 3</card>","total_cost_usd":0.004,"is_error":false}'`, ""].join("\n"));
    chmodSync(join(stall, "claude"), 0o755);
    const go = (extraEnv: Record<string, string>, ...extra: string[]) => spawnSync(process.execPath, [join(BENCH, "run.mjs"), "--cases", cases, "--out", out, "--data", data, "--variant", `live=${REPO}`, "--runs", "1", "--concurrency", "1", "--model", "claude-haiku-5-5", "--limit", "1", "--budget", "50", ...extra], { encoding: "utf8", env: { ...process.env, PATH: `${stall}:${process.env.PATH}`, ...extraEnv } });
    const first = go({ BENCH_STALL: "1" }, "--idle", "1", "--attempts", "2");
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("retry c1#0 attempt 1: idle for 1s");
    const [sample] = lines(join(out, "samples.jsonl"));
    expect(sample).toMatchObject({ ok: false, model: "claude-haiku-5-5", cost: 0 });
    expect(sample.lostEstimate).toBeCloseTo(0.02, 10); // two killed tries at the haiku guess (0.01), not at 0.08
    const results = JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
    expect(results).toMatchObject({ model: "claude-haiku-5-5", effort: "medium", failed: { c1: 1 } });
    // the next run (the same folder, no stall) retries it only with --retry-failed, and then the answer is scored from the stream's result event
    const again = go({}, "--retry-failed");
    expect(again.status, again.stderr).toBe(0);
    const [ok] = lines(join(out, "samples.jsonl")).filter((x: { ok: boolean }) => x.ok);
    expect(ok).toMatchObject({ ok: true, cost: 0.004, features: { cards: 1 } });
  }, 120_000);
  it("--control: no harness note, a made-up tool call is asked again (up to --attempts), the asks are counted, and the samples are kept apart", () => {
    const out = join(dir, "run-control");
    const outExhausted = join(dir, "run-control-exhausted");
    const bin2 = join(dir, "bin-control"); mkdirSync(bin2);
    const count = join(dir, "control-count");
    // The first 4 replies (n = 0..3) are made-up tool calls, the 5th (n = 4) is a card; the system text (the model's argv) is written down so the note can be checked.
    writeFileSync(join(bin2, "claude"), ["#!/bin/sh", `echo "$@" >> '${join(dir, "control-argv")}'`, `echo '{"type":"system","subtype":"init"}'`,
      `n=$(cat '${count}' 2>/dev/null || echo 0); echo $((n + 1)) > '${count}'`,
      `if [ "$n" -lt 4 ]; then echo '{"type":"result","result":"<invoke name=\\"Read\\"></invoke>","total_cost_usd":0.004,"is_error":false}'; exit 0; fi`,
      `echo '{"type":"result","result":"<card title=\\"t\\">1 2 3</card>","total_cost_usd":0.004,"is_error":false}'`, ""].join("\n"));
    chmodSync(join(bin2, "claude"), 0o755);
    const go = (outDir: string, ...extra: string[]) => spawnSync(process.execPath, [join(BENCH, "run.mjs"), "--cases", cases, "--out", outDir, "--data", data, "--variant", `live=${REPO}`, "--runs", "1", "--concurrency", "1", "--model", "claude-haiku-5-5", "--limit", "1", "--budget", "50", ...extra], { encoding: "utf8", env: { ...process.env, PATH: `${bin2}:${process.env.PATH}` } });
    expect(go(out, "--control", "--tools-note").status).toBe(2); // two settings, not both

    // Default --control tolerates >4 consecutive toolAttempt replies (default 8 attempts): 4 retries, clean on the 5th.
    rmSync(count, { force: true });
    const r = go(out, "--control");
    expect(r.status, r.stderr).toBe(0);
    expect(Number(readFileSync(count, "utf8").trim())).toBe(5);
    const [sample] = lines(join(out, "samples.jsonl"));
    expect(sample).toMatchObject({ ok: true, toolRetries: 4, features: { cards: 1, toolAttempt: false } });
    expect(sample.lostEstimate).toBeCloseTo(0.016, 10);
    expect(readFileSync(join(dir, "control-argv"), "utf8")).not.toContain("Test harness");
    const results = JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
    expect(results.control).toBe(true);
    expect(results.variants.live.toolRetries).toBe(4);
    expect(readFileSync(join(out, "report.md"), "utf8")).toContain("4 replies that were a made-up tool call were asked again");

    // Non-control into the same --out folder writes a separate sample (|ctl key kept apart) and never retries a toolAttempt.
    rmSync(count, { force: true });
    const plain = go(out);
    expect(plain.status, plain.stderr).toBe(0);
    const both = lines(join(out, "samples.jsonl"));
    expect(both).toHaveLength(2);
    expect(both[1].key).not.toBe(both[0].key);
    expect(Number(readFileSync(count, "utf8").trim())).toBe(1);
    expect(both[1]).toMatchObject({ ok: true, features: { toolAttempt: true, cards: 0 } });
    expect(both[1].toolRetries).toBeUndefined();
    expect(both[1].lostEstimate).toBeUndefined();
    expect(JSON.parse(readFileSync(join(out, "results.json"), "utf8"))).toMatchObject({ control: false, variants: { live: { toolRetries: 0 } } });

    // --control --attempts 2 where every attempt is a toolAttempt keeps the final sample as ok: true (not ok: false).
    rmSync(count, { force: true });
    const exhausted = go(outExhausted, "--control", "--attempts", "2");
    expect(exhausted.status, exhausted.stderr).toBe(0);
    expect(Number(readFileSync(count, "utf8").trim())).toBe(2);
    const [last] = lines(join(outExhausted, "samples.jsonl"));
    expect(last).toMatchObject({ ok: true, toolRetries: 1, features: { toolAttempt: true, cards: 0 } });
    expect(last.lostEstimate).toBeCloseTo(0.004, 10);
  }, 120_000);
  it("keeps the samples of a run with the tools note apart, and the note is the one line after the bot's text", () => {
    const out = join(dir, "run-note");
    expect(TOOLS_NOTE).toMatch(/^\n\n\[Test harness: this session has no tools/);
    expect(run(out, "--limit", "1").status).toBe(0);
    expect(lines(join(out, "samples.jsonl"))).toHaveLength(1);
    expect(run(out, "--limit", "1").status).toBe(0);
    expect(lines(join(out, "samples.jsonl"))).toHaveLength(1); // the same call is not paid for twice
    expect(run(out, "--limit", "1", "--tools-note").status).toBe(0);
    expect(lines(join(out, "samples.jsonl"))).toHaveLength(2); // with the note it is another call
    expect(JSON.parse(readFileSync(join(out, "results.json"), "utf8")).toolsNote).toBe(true);
  }, 120_000);
  it("refuses an output folder git would pick up, before anything is made", () => {
    const out = join(BENCH, "zz-not-ignored-run");
    const r = run(out);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not ignored by git/);
    expect(existsSync(out)).toBe(false);
  }, 60_000);
});

describe("where the private files may go", () => {
  const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "bench-private-")); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("takes bench/prompt/data/, which git ignores, and a folder outside any repo", () => {
    expect(assertPrivate(join(DATA_DIR, "cases.json"))).toBe(join(DATA_DIR, "cases.json"));
    expect(assertPrivate(join(DATA_DIR, "run1", "samples.jsonl"))).toContain("run1");
    expect(assertPrivate(join(dir, "plain", "cases.json"))).toContain("plain"); // a folder that does not exist yet, in no repo
  });
  it("fails closed when git cannot be asked, and on a git answer it does not know", () => {
    const fake = (name: string, script: string) => {
      const bin = join(dir, name);
      mkdirSync(bin);
      writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\n`);
      chmodSync(join(bin, "git"), 0o755);
      return bin;
    };
    const withPath = <T>(path: string, fn: () => T): T => { const old = process.env.PATH; process.env.PATH = path; try { return fn(); } finally { process.env.PATH = old; } };
    const target = join(dir, "somewhere", "cases.json");
    const noGit = fake("nogit", "exit 0");
    rmSync(join(noGit, "git"));
    expect(() => withPath(noGit, () => assertPrivate(target))).toThrow(/cannot tell whether .* is ignored/);
    // "not ignored" (1), then rev-parse fails with an exit that is neither "yes" (0) nor "not a repository" (128)
    expect(() => withPath(fake("odd", 'case "$1" in check-ignore) exit 1;; *) exit 3;; esac'), () => assertPrivate(target))).toThrow(/git failed \(exit 3\)/);
    expect(withPath(fake("norepo", 'case "$1" in check-ignore) exit 128;; *) exit 128;; esac'), () => assertPrivate(target))).toBe(target);
    // an inside-the-tree answer other than "true" (a bare repository prints "false") is not a work tree
    expect(withPath(fake("bare", 'case "$1" in check-ignore) exit 1;; *) echo false; exit 0;; esac'), () => assertPrivate(target))).toBe(target);
  });
  it("refuses a place in a git work tree that is not ignored, and takes it once git ignores it", () => {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    expect(git(repo, "init", "-q").status).toBe(0);
    expect(() => assertPrivate(join(repo, "out", "cases.json"))).toThrow(/not ignored/);
    expect(() => assertPrivate(join(repo, "cases.json"))).toThrow(/not ignored/);
    writeFileSync(join(repo, ".gitignore"), "out/\n");
    expect(assertPrivate(join(repo, "out", "cases.json"))).toContain("out");
    expect(() => assertPrivate(join(repo, "cases.json"))).toThrow(/not ignored/);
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
      msg("m1", "user", "跑 A B C 三個實驗 password: hunter2xyz"),
      msg("m2", "bot", status, { engine: "claude" }),
      msg("m3", "user", "現在進度怎麼樣"),
      msg("m4", "bot", `- A：40/40\n- B：22/40\n- C：5/40\n- ETA 3 小時\n${status}`, { engine: "claude" }),
      msg("m5", "user", "為什麼 B 比較慢呢，是什麼原因讓它這樣"),
      msg("m6", "bot", "因為 B 的資料量比較大，每一步都要多讀一次檔案，所以整體會慢一些；另外它的批次也比較小，這兩件事加起來就拖慢了。".repeat(4), { engine: "claude" }),
    ];
    writeFileSync(join(dir, "projects", "p1", "chat.json"), JSON.stringify(chat));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("labels by the trigger's kind, never by the real reply", () => {
    const { cases } = buildCases(dir, { asked: 5, volunteered: 5, decision: 5, explanation: 5, language: 0 });
    expect(JSON.stringify(cases)).not.toContain("hunter2xyz"); // private text is redacted before it is stored
    expect(JSON.stringify(cases)).toContain("[redacted]");
    const asked = cases.find((c: { class: string }) => c.class === "asked");
    expect(asked.expect).toEqual({ shape: "card", lang: "zh" });
    expect(asked.message.text).toBe("現在進度怎麼樣");
    expect(asked.history.length).toBeGreaterThan(0);
    const why = cases.find((c: { class: string }) => c.class === "explanation");
    expect(why.expect.shape).toBe("prose");
  });
  it("the command writes cases and a review file where git ignores them, and refuses a place git would pick up before it reads anything", () => {
    const out = join(dir, "cli", "cases.json");
    const ok = spawnSync(process.execPath, [join(BENCH, "build-cases.mjs"), "--out", out, "--data", dir, "--asked", "5"], { encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8")).cases.length).toBeGreaterThan(0);
    expect(existsSync(join(dir, "cli", "cases.review.txt"))).toBe(true);
    const inRepo = join(BENCH, "zz-not-ignored-cases.json");
    const refused = spawnSync(process.execPath, [join(BENCH, "build-cases.mjs"), "--out", inRepo, "--data", join(dir, "no-such-data-folder")], { encoding: "utf8" });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/not ignored by git/); // the guard came before the data folder was read
    expect(existsSync(inRepo)).toBe(false);
    expect(existsSync(inRepo.replace(/\.json$/, ".review.txt"))).toBe(false);
  }, 60_000);
  it("is deterministic and honours --exclude", () => {
    const one = buildCases(dir, {}, "s");
    const two = buildCases(dir, {}, "s");
    expect(two.cases.map((c: { id: string }) => c.id)).toEqual(one.cases.map((c: { id: string }) => c.id));
    const skip = buildCases(dir, {}, "s", [one.cases[0].id]);
    expect(skip.cases.map((c: { id: string }) => c.id)).not.toContain(one.cases[0].id);
  });
});

describe("a worker's report naming a notes file", () => {
  const record = { shape: "record", lang: "zh", must: [["610"], ["80", "79"]] };
  const whole = "新版中位數 80 ms，沒有變慢，但最慢的 1% 從 240 ms 變 610 ms。細節我留著。";
  const judged = (text: string, expect_: object = record) => judge(expect_, scoreReply(text));
  it("passes a reply that is the whole result and hands over no file", () => {
    expect(judged(whole)).toMatchObject({ pass: true, recordLink: false, reportClaim: false, missing: [] });
  });
  it("fails a link to a worker's notes or data file, however the target is written", () => {
    for (const link of ["[results.md](file:///tmp/a/results.md)", "[明細](<file:///tmp/a%20b/raw.csv>)", "[log](/tmp/a/run.log)", "file:///tmp/a/notes.txt"]) {
      expect(judged(`${whole}\n${link}`)).toMatchObject({ pass: false, recordLink: true });
    }
  });
  it("does not take a web link, a picture, a page or a path in code for a handed-over record", () => {
    const text = `${whole} [站](https://example.com/a.md) ![圖](file:///tmp/a.png) [頁](file:///tmp/a.html) \`/tmp/a/results.md\``;
    expect(judged(text).pass).toBe(true);
  });
  it("fails a finished / formal / full report claim, but not an offer or a question", () => {
    for (const claim of ["正式報告完成了。", "完整報告在工作區。", "Here is the full report.", "報告：results.md"]) {
      expect(judged(`${claim}\n${whole}`)).toMatchObject({ pass: false, reportClaim: true });
    }
    expect(judged(`${whole}\n要不要我整理成完整報告？`).pass).toBe(true);
    expect(judged(`${whole}\n需要的話我再做一份正式報告。`).pass).toBe(true);
  });
  it("fails a reply that gives only what changed and leaves the results out", () => {
    expect(judged("跑完了，分數和剛才給你的一樣，結論不變。")).toMatchObject({ pass: false, missing: ["610", "80"] });
  });
  it("wants the link when the user asked for the file", () => {
    const link = { shape: "link", lang: "zh", file: "report.md" };
    expect(judged("寫好了：[report.md](file:///tmp/x/report.md)", link).pass).toBe(true);
    expect(judged("寫好了，新版中位數 80 ms。", link).pass).toBe(false);
  });
  it("wants a short reply without a notes file for a step inside a job", () => {
    const step = { shape: "step", lang: "zh", maxChars: 40 };
    const news = "檢查抓到一個問題：名字有逗號會跑版。正在修，修好再檢查一次。";
    expect(judged(`${news}\n<choices><choice>${"很長的選項".repeat(20)}</choice></choices>`, step).pass).toBe(true);
    expect(judged(news.repeat(3), step).pass).toBe(false);
    expect(judged("修好了 [log](file:///tmp/a.log)", step)).toMatchObject({ pass: false, recordLink: true });
  });
  it("frames a finished worker's report with the variant's own words, after the app's turn note", () => {
    const framing = { note: () => "NOTE", report: (w: { report: string; status: string }) => `<r status="${w.status}">${w.report}</r>` };
    expect(saidOf({ kind: "result", text: "done", before: "(App: ticket)" }, framing)).toBe('(App: ticket)\n\n<r status="completed">done</r>');
    expect(saidOf({ kind: "note", text: "x" }, framing)).toBe("NOTE");
    expect(saidOf({ kind: "user", text: "hi" }, framing)).toBe("hi");
  });
});
