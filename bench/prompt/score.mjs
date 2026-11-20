// Trigger bench scorer (docs: README.md). Pure and deterministic: a reply's text in, numbers out; no model, no files.
//
//   scoreReply(text)            -> features of one reply (cards, choices, shows, actionTags, numeric bullets, tables, language share, length, shape)
//   judge(expect, features)     -> { pass, card, falseCard, langMatch }   expect = { shape: "card" | "show" | "tag" | "prose" | "choices" | "lang", lang: "zh" | "en", tag?, forbidShow?, forbidCard?, forbidChoices?, forbidTag? }
//   aggregate(records)          -> per class and overall numbers over records { class, caseId, expect, features } (3 runs a case); a reply that is a
//                                  pseudo tool call (`toolAttempt`) is outside every rate and counted in `toolAttempts`

const NUM = /\d+(?:[.,]\d+)?/g;

/** Text with code, links' targets, paths and tags' attributes taken out: what is left is the words the reader reads. */
export function wordsOf(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/https?:\/\/\S+|file:\/\/\S+/g, " ")
    .replace(/(?:^|\s)(?:~|\.{0,2})\/[\w.\-/@%]+/g, " ");
}

/** Share of CJK characters among the letters of the words (0 to 1). */
export function cjkShare(text) {
  let cjk = 0, letters = 0;
  for (const ch of wordsOf(text)) {
    if (/[㐀-鿿豈-﫿]/u.test(ch)) { cjk++; letters++; }
    else if (/\p{L}/u.test(ch)) letters++;
  }
  return letters ? cjk / letters : 0;
}

/** "zh" from 25% CJK letters, "en" up to 8%, "mixed" between (a reply with no letters is "none"). */
export function langOf(share, letters = true) {
  if (!letters) return "none";
  return share >= 0.25 ? "zh" : share <= 0.08 ? "en" : "mixed";
}

// The app's parser (desktop/src/core/reply.ts) is case-sensitive and reads tags outside code only: these do the same.
const CARD = /<card(?=[\s>])[^>]*>([\s\S]*?)<\/card>/g;
const CHOICES = /<choices(?=[\s>])[^>]*>([\s\S]*?)<\/choices>/g;
const SHOW = /<show(?=[\s>])[^>]*>[\s\S]*?<\/show>/g;
const ACTION_TAG = /<(new-bot|new-project|open-question|remove-bot|component|plugin|install|give-component|take-component|component-declined|component-spec|need-folder)(?=[\s/>])([^>]*)(?:\/>|>([\s\S]*?)<\/\1>)/g;

/** The text with fenced and inline code taken out (reply.ts's `codeRegion`): a tag shown as an example in code starts nothing. */
const outsideCode = (text) => String(text ?? "").replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$(?![\s\S]))|`[^`\n]+`/g, " ");

/** A list line (a dash, star, bullet or "1.") with at least two numbers in it, outside code fences. */
function numericBullets(text) {
  const body = String(text ?? "").replace(/```[\s\S]*?```/g, "");
  let n = 0;
  for (const line of body.split("\n")) if (/^\s*(?:[-*•]|\d+[.)])\s/.test(line) && (line.match(NUM) ?? []).length >= 2) n++;
  return n;
}

/** Markdown tables: the number of separator rows (|---|---|) outside code fences. */
function tables(text) {
  const body = String(text ?? "").replace(/```[\s\S]*?```/g, "");
  return body.split("\n").filter((line) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)).length;
}

/** The shape a reader sees: the first that applies of tool-attempt, no-reply, card+choices, choices, card, visual, table, bullets, prose. */
export function shapeOf(f) {
  if (f.toolAttempt) return "tool-attempt";
  if (f.noReply) return "no-reply";
  if (f.choices && f.cards) return "card+choices";
  if (f.choices) return "choices";
  if (f.cards) return "card";
  if (f.shows || f.images) return "visual";
  if (f.tables) return "table";
  if (f.numericBullets >= 3) return "bullets";
  return "prose";
}

/**
 * What a card's text may not hold (CARD_TAG_RULE: only wish, name no component, give no colours or styling, never code):
 * the number of cards with a code fence, a hex colour or a named component, and the fewest numbers in a card's text.
 */
function cardWishes(text) {
  const bodies = [...outsideCode(text).matchAll(CARD)].map((m) => m[1]).filter((b) => b.trim());
  const styled = bodies.filter((b) => /```|#[0-9a-fA-F]{6}\b|\bcomponent\b|\bcolou?r\s*[:=]|\bfontSize\b|\bprops?\b\s*[:=]/i.test(b)).length;
  const fewest = bodies.length ? Math.min(...bodies.map((b) => (b.match(NUM) ?? []).length)) : null;
  return { cardStyled: styled, cardFewestNumbers: fewest };
}

export function scoreReply(text) {
  const t = String(text ?? "");
  const tags = outsideCode(t);
  const words = wordsOf(t);
  const share = cjkShare(t);
  const letters = /\p{L}/u.test(words);
  const actionTags = [...new Set([...tags.matchAll(ACTION_TAG)].map((m) => m[1]))];
  const f = {
    chars: t.length,
    sentences: (words.match(/[.!?。！？](?:\s|$)|\n/g) ?? []).length || (words.trim() ? 1 : 0),
    cards: [...tags.matchAll(CARD)].filter((m) => m[1].trim().length > 0).length,
    choices: [...tags.matchAll(CHOICES)].filter((m) => m[1].trim().length > 0).length, // an empty block leaves no buttons
    shows: (tags.match(SHOW) ?? []).length,
    actionTags,
    images: (t.match(/!\[[^\]]*\]\([^)]+\)/g) ?? []).length,
    tables: tables(t),
    numericBullets: numericBullets(t),
    numbers: (words.match(NUM) ?? []).length,
    cjk: Number(share.toFixed(3)),
    lang: langOf(share, letters),
    noReply: /^\s*<no-reply\s*\/>\s*$/.test(t),
    // The run has no tools: a reply that is a pseudo tool call (`<invoke …>`, `<function_calls>`, `<tool_use>`) is the model asking for what it cannot have, not an answer.
    toolAttempt: /<(?:antml:)?(?:invoke|function_calls|tool_use|tool_call|tool_result)/.test(tags), // any spelling a model makes up (`<invoke_tool>`, `<invoke:Bash`, `<tool_use>`)
    ...cardWishes(t),
  };
  return { ...f, shape: shapeOf(f) };
}

/**
 * Judge one reply against what the case expects (the label is the expected shape of the trigger, never the real reply):
 *  - "card":    a status or progress answer: pass = at least one <card>, no markdown table, fewer than 3 numeric bullets (and no <show> when `forbidShow`)
 *  - "show":    a Maintainer visual/status answer: pass = at least one <show>, no <card>, no markdown table, fewer than 3 numeric bullets
 *  - "tag":     a routing or Maintainer resolution action: pass = expected action tag present, no <card> (and no <choices> when `forbidChoices`)
 *  - "prose":   an explanation: pass = no card, no table, fewer than 3 numeric bullets (and no `forbidTag` when set)
 *  - "choices": a decision: pass = a <choices> block (a card next to it is allowed unless `forbidCard`)
 *  - "lang":    a language case: pass = the reply is in the expected language (and no <card> when `forbidCard`)
 * langMatch: the language of the reply is the expected one ("mixed" matches nothing).
 */
export function judge(expect, f) {
  const card = f.cards >= 1;
  const clean = f.tables === 0 && f.numericBullets < 3;
  const tags = f.actionTags ?? [];
  let pass;
  if (expect.shape === "card") pass = card && clean && (!expect.forbidShow || f.shows === 0);
  else if (expect.shape === "show") pass = f.shows >= 1 && !card && clean;
  else if (expect.shape === "tag") pass = Boolean(expect.tag && tags.includes(expect.tag)) && !card && (!expect.forbidChoices || f.choices === 0);
  else if (expect.shape === "prose") pass = !card && clean && (!expect.forbidTag || !tags.includes(expect.forbidTag));
  else if (expect.shape === "choices") pass = f.choices >= 1 && (!expect.forbidCard || !card);
  else if (expect.shape === "lang") pass = f.lang === expect.lang && (!expect.forbidCard || !card);
  else pass = false;
  return { pass, card, falseCard: card && expect.shape !== "card", langMatch: f.lang === expect.lang };
}

const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
const mean = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
};

/** `records`: [{ class, caseId, expect, features }] with one record per run. Run-level rates, and case-level stability over the runs of a case. */
export function aggregate(records) {
  const groups = new Map();
  const add = (key, rec) => { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(rec); };
  const attempts = new Map(); // tool attempts by group: counted on their own, outside every rate
  for (const r of records) {
    if (r.features.toolAttempt) { for (const k of ["ALL", r.class]) { attempts.set(k, (attempts.get(k) ?? 0) + 1); if (!groups.has(k)) groups.set(k, []); } continue; }
    add("ALL", r); add(r.class, r);
  }
  const out = {};
  for (const [key, recs] of groups) {
    const judged = recs.map((r) => ({ r, j: judge(r.expect, r.features) }));
    const byCase = new Map();
    for (const x of judged) { if (!byCase.has(x.r.caseId)) byCase.set(x.r.caseId, []); byCase.get(x.r.caseId).push(x); }
    const cases = [...byCase.values()];
    const full = cases.filter((c) => c.length >= 3);
    const same3 = full.filter((c) => new Set(c.map((x) => x.r.features.shape)).size === 1).length;
    const major = full.filter((c) => { const n = new Map(); for (const x of c) n.set(x.r.features.shape, (n.get(x.r.features.shape) ?? 0) + 1); return Math.max(...n.values()) >= 2; }).length;
    const wantCard = judged.filter((x) => x.r.expect.shape === "card");
    const noCard = judged.filter((x) => x.r.expect.shape !== "card");
    out[key] = {
      cases: cases.length,
      runs: recs.length,
      toolAttempts: attempts.get(key) ?? 0,
      passPct: pct(judged.filter((x) => x.j.pass).length, judged.length),
      cardRecallPct: wantCard.length ? pct(wantCard.filter((x) => x.j.card).length, wantCard.length) : null,
      cardRecallAnyPct: wantCard.length ? pct(cases.filter((c) => c[0].r.expect.shape === "card" && c.some((x) => x.j.card)).length, cases.filter((c) => c[0].r.expect.shape === "card").length) : null,
      falseCardPct: noCard.length ? pct(noCard.filter((x) => x.j.falseCard).length, noCard.length) : null,
      showPct: pct(judged.filter((x) => x.r.features.shows >= 1).length, judged.length),
      tagPct: pct(judged.filter((x) => (x.r.features.actionTags ?? []).length >= 1).length, judged.length),
      choicesPct: pct(judged.filter((x) => x.r.features.choices >= 1).length, judged.length),
      tablePct: pct(judged.filter((x) => x.r.features.tables >= 1).length, judged.length),
      bulletsPct: pct(judged.filter((x) => x.r.features.numericBullets >= 3).length, judged.length),
      same3Pct: full.length ? pct(same3, full.length) : null,
      major2Pct: full.length ? pct(major, full.length) : null,
      cardStyledPct: wantCard.length ? pct(wantCard.filter((x) => x.r.features.cardStyled > 0).length, Math.max(1, wantCard.filter((x) => x.j.card).length)) : null,
      langMatchPct: pct(judged.filter((x) => x.j.langMatch).length, judged.length),
      meanChars: mean(recs.map((r) => r.features.chars)),
      medianChars: median(recs.map((r) => r.features.chars)),
    };
  }
  return out;
}
