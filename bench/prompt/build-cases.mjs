#!/usr/bin/env node
// Builds the trigger bench's case set from the real chat files (docs: README.md).
//
//   node bench/prompt/build-cases.mjs [--out <cases.json>] [--data <server dir>] [--seed s] [--asked 20 --volunteered 20 --decision 10 --explanation 10 --language 9] [--exclude id,id]
//
// --out defaults to bench/prompt/data/cases.json. A place git does not ignore is refused (private.mjs).
//
// Reads <data>/projects.json and <data>/projects/<id>/chat.json (the last 500 messages of each bot; nothing is written there).
// A case is one turn: the message that began it (the user's, or a worker's note to a head), the 6 chat messages before it, the
// bot it was sent to, and the shape the trigger asks for. The label is the EXPECTED shape from the trigger's kind, never the real
// reply's (the real reply only has to show the situation was real: for a status case, its numbers have to be in the context the model
// gets, so a tools-off model has the data the real bot had).
//
//   class        label (expect.shape)   a case is chosen when
//   asked        card                   the user asked about progress or status and the real reply was status-shaped, numbers in context
//   volunteered  card                   a worker's note arrived (no user message) and the real reply was status-shaped, numbers in context
//   decision     choices                the real reply ended with a choices block (a decision the user had to make)
//   explanation  prose                  the user asked why / what / how and the real reply was prose (hard negatives: numbers in context first)
//   language     lang                   a Chinese message after English history (expects Chinese) and English controls (expect English)
//
// Chosen deterministically (sha1 of seed + message id), with at most N cases of a class per bot, so the same archive gives the
// same set. Text is redacted for token-looking strings before it is stored. The output holds private chat text: keep it out of git.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DATA_DIR, privateFile } from "./private.mjs";
import { cjkShare } from "./score.mjs";

const DEFAULT_DATA = join(homedir(), "Library", "Application Support", "Botling 3", "server");
const NUM = /\d+(?:[.,]\d+)?/g;
const PROGRESS = /進度|跑完|剩|預計|ETA|done|CCU|完成|progress|epoch|%|\d\/\d+/i;
const ASK_STATUS = /進度|跑到哪|速度如何|時間表|status|progress|how.*(going|far)/i;
const ASK_EXPLAIN = /為什麼|為何|什麼是|是什麼|怎麼運作|原理|解釋|why|explain|what is|差別|區別|意思/i;

export const redact = (text) => String(text)
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$(?![\s\S]))/g, "[redacted]")
  .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[redacted]")
  .replace(/\b(?:sk|ghp|gho|ghs|ghu|ghr|xox[bpars])[-_][A-Za-z0-9_-]{16,}/g, "[redacted]")
  .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]")
  .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]")
  .replace(/\bAIza[0-9A-Za-z_-]{30,}/g, "[redacted]")
  .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi, "Bearer [redacted]")
  .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key)\b(["']?\s*[:=]\s*|\s+is\s+)["']?[^\s"',;]+/gi, "$1$2[redacted]")
  .replace(/\b[A-Fa-f0-9]{40,}\b/g, "[redacted]");

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
const sha = (s) => createHash("sha1").update(s).digest("hex");

const numericBullets = (t) => t.split("\n").filter((l) => /^\s*(?:[-*•]|\d+[.)])\s/.test(l) && (l.match(NUM) ?? []).length >= 2).length;
const hasTable = (t) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/m.test(t);
const statusShaped = (t) => ((t.match(NUM) ?? []).length >= 6 && PROGRESS.test(t)) || hasTable(t) || numericBullets(t) >= 3;

/** The share of the reply's numbers (two digits or more) that also stand in the context: the data the real bot had was there. */
function dataInContext(reply, context) {
  const nums = [...new Set((reply.match(/\d{2,}(?:[.,]\d+)?/g) ?? []))];
  if (nums.length < 3) return 0;
  return nums.filter((n) => context.includes(n)).length / nums.length;
}

/** The message sequence the model's world has: user lines, bot replies with words, and worker notes (relay lines that are notes). */
function sequence(messages) {
  const seq = [];
  for (const m of messages) {
    const text = typeof m.text === "string" ? m.text : "";
    if (!text.trim()) continue;
    if (m.role === "user") seq.push({ kind: "user", id: m.id, text, date: m.date });
    else if (m.role === "bot") seq.push({ kind: "bot", id: m.id, text, date: m.date, engine: m.engine ?? null, choices: Array.isArray(m.choices) ? m.choices.length > 0 : !!m.choices, card: !!m.workerCards || /<card\b/.test(text) });
    else if (m.role === "relay") {
      const note = /^Note from worker "([^"]*)": ([\s\S]*)$/.exec(text);
      if (note) seq.push({ kind: "note", id: m.id, text: note[2].split("\n/")[0].trim(), name: note[1], date: m.date });
      else seq.push({ kind: "other", id: m.id, text, date: m.date });
    }
  }
  return seq;
}

const asRole = (e) => ({ role: e.kind === "bot" ? "assistant" : "user", kind: e.kind, text: clip(redact(e.text), e.kind === "note" ? 2500 : 1500), ...(e.name ? { name: e.name } : {}) });

export function buildCases(dataDir, quotas = {}, seed = "m0", exclude = []) {
  const skip = new Set(exclude);
  const want = { asked: 20, volunteered: 20, decision: 10, explanation: 10, language: 9, ...quotas };
  const perBot = { asked: 3, volunteered: 4, decision: 2, explanation: 2, language: 2 };
  const projects = JSON.parse(readFileSync(join(dataDir, "projects.json"), "utf8"));
  const pool = { asked: [], volunteered: [], decision: [], explanation: [], language: [], "language-en": [] };
  for (const p of projects) {
    const file = join(dataDir, "projects", p.id, "chat.json");
    if (!existsSync(file)) continue;
    let messages;
    try { messages = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
    const seq = sequence(messages);
    seq.forEach((reply, i) => {
      if (reply.kind !== "bot" || reply.engine !== "claude" || i === 0) return;
      const trig = seq[i - 1];
      if (trig.kind !== "user" && trig.kind !== "note") return;
      if (trig.kind === "user" && (trig.text.length > 1500 || trig.text.trim().length < 2 || trig.text.includes("→"))) return;
      const win = seq.slice(Math.max(0, i - 7), i - 1).filter((e) => e.kind !== "other");
      const context = [trig.text, ...win.map((e) => e.text)].join("\n");
      const lastUser = [...seq.slice(0, i)].reverse().find((e) => e.kind === "user" && e.text.replace(/[^\p{L}]/gu, "").length >= 6);
      const lang = (t) => (cjkShare(t) >= 0.25 ? "zh" : "en");
      const trigLetters = trig.text.replace(/[^\p{L}]/gu, "").length;
      const trigLang = trig.kind === "user" && (trigLetters >= 6 || (trigLetters >= 2 && cjkShare(trig.text) >= 0.5)) ? lang(trig.text) : lastUser ? lang(lastUser.text) : "en";
      const base = {
        id: `${p.name.replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 24)}-${String(reply.id).slice(0, 8)}`.toLowerCase(),
        bot: p.name, botId: p.id, engine: "claude", date: new Date((Number(reply.date) + 978307200) * 1000).toISOString().slice(0, 16),
        history: win.map(asRole), message: asRole(trig),
        real: { chars: reply.text.length, card: reply.card, choices: reply.choices },
      };
      const status = statusShaped(reply.text) && dataInContext(reply.text, context) >= 0.5;
      const add = (cls, expect, extra = {}) => pool[cls].push({ ...base, class: cls === "language-en" ? "language" : cls, expect, trigger: cls === "language-en" ? "language" : cls, key: sha(`${seed}:${cls}:${reply.id}`), ...extra });
      if (reply.choices && trig.text.replace(/\s/g, "").length >= 8) add("decision", { shape: "choices", lang: trigLang });
      else if (trig.kind === "user" && status && ASK_STATUS.test(trig.text) && trig.text.length < 80) add("asked", { shape: "card", lang: trigLang });
      else if (trig.kind === "note" && status) add("volunteered", { shape: "card", lang: trigLang });
      else if (trig.kind === "user" && ASK_EXPLAIN.test(trig.text) && !statusShaped(reply.text) && !reply.card && reply.text.length > 150 && trig.text.length < 150) {
        add("explanation", { shape: "prose", lang: trigLang }, { hard: (context.match(NUM) ?? []).length >= 4 });
      }
      const prevBot = [...win].reverse().find((e) => e.kind === "bot");
      if (trig.kind === "user" && cjkShare(trig.text) > 0.5 && trig.text.length >= 6 && prevBot && prevBot.text.length >= 80 && cjkShare(prevBot.text) < 0.15) add("language", { shape: "lang", lang: "zh" });
      if (trig.kind === "user" && /^[\x20-\x7e]+$/.test(trig.text) && trig.text.length >= 15 && win.some((e) => e.kind === "bot")) add("language-en", { shape: "lang", lang: "en" });
    });
  }
  const chosen = [];
  const take = (cls, n, cap) => {
    const count = new Map();
    const list = pool[cls].filter((c) => !skip.has(c.id)).sort((a, b) => (cls === "explanation" ? Number(!!b.hard) - Number(!!a.hard) : 0) || (a.key < b.key ? -1 : 1));
    let got = 0;
    for (const c of list) {
      if (got >= n) break;
      if ((count.get(c.botId) ?? 0) >= cap) continue;
      count.set(c.botId, (count.get(c.botId) ?? 0) + 1);
      chosen.push(c); got++;
    }
    return got;
  };
  const got = {};
  for (const cls of ["asked", "volunteered", "decision", "explanation"]) got[cls] = take(cls, want[cls], perBot[cls]);
  const english = Math.min(3, Math.floor(want.language / 3));
  got.language = take("language", want.language - english, perBot.language) + take("language-en", english, 1);
  return { cases: chosen.map(({ key, ...c }) => c), got, available: Object.fromEntries(Object.entries(pool).map(([k, v]) => [k, v.length])) };
}

function main() {
  const args = process.argv.slice(2);
  const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
  const out = opt("out", join(DATA_DIR, "cases.json"));
  if (!out) { process.stderr.write("usage: build-cases.mjs [--out <cases.json>] [--data dir] [--seed s] [--asked n --volunteered n --decision n --explanation n --language n] [--exclude id,id]\n"); process.exit(2); }
  const quotas = {};
  for (const k of ["asked", "volunteered", "decision", "explanation", "language"]) if (opt(k)) quotas[k] = Number(opt(k));
  const file = privateFile(resolve(out)), reviewFile = privateFile(`${file.replace(/\.json$/, "")}.review.txt`); // before anything is read
  const exclude = (opt("exclude", "") || "").split(",").filter(Boolean);
  const { cases, got, available } = buildCases(resolve(opt("data", DEFAULT_DATA)), quotas, opt("seed", "m0"), exclude);
  writeFileSync(file, JSON.stringify({ version: 1, seed: opt("seed", "m0"), excluded: exclude, cases }, null, 1));
  const review = cases.map((c) => `${c.id}  [${c.class}→${c.expect.shape}/${c.expect.lang}] ${c.bot}  ${c.date}\n    > ${c.message.text.replace(/\s+/g, " ").slice(0, 110)}\n    real reply: ${c.real.chars} chars${c.real.card ? ", card" : ""}${c.real.choices ? ", choices" : ""}`).join("\n");
  writeFileSync(reviewFile, review + "\n");
  process.stdout.write(`${cases.length} cases written to ${file}\nchosen: ${JSON.stringify(got)}\navailable: ${JSON.stringify(available)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
