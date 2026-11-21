// TEMPORARY (L-010 batch mutation check for the bot/long-output-inline review; removed in the next commit).
// Copies the worktree, then for each mutant patches one src file in the copy and runs vitest on that mutant's related files there.
// No selected test reads out/ (L-017), so nothing is rebuilt per mutant.
import { it } from "vitest";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const root = dirname(desktop);
const ALL: string[] = ["test/unit/browser-pane.test.ts", "test/unit/browser-pdf.test.ts", "test/unit/delegation-prompt-snapshot.test.ts", "test/unit/inline-blocks.test.ts", "test/unit/long-reply.test.ts", "test/unit/markdown-preview.test.ts", "test/unit/md-link-preview.test.ts", "test/unit/phase5c.test.ts", "test/unit/prompt-arch-v2.test.ts", "test/unit/prompt-arch.test.ts", "test/unit/prompt-matrix.test.ts", "test/unit/report-button-chat.test.ts", "test/unit/report-button.test.ts", "test/unit/report-preview.test.ts", "test/unit/worktree-cwd.test.ts"];

// [name, file (relative to desktop/), find, replace, related test files]
const M: [string, string, string, string, string[]][] = [
  ["P1 a .md result gets a src", "src/core/page-preview.ts", "&& !markdownResult && !button) object.src", "&& !button) object.src", ["test/unit/markdown-preview.test.ts", "test/unit/report-button.test.ts"]],
  ["P2 a linked .html gets a src", "src/core/page-preview.ts", "&& !markdownResult && !button) object.src", "&& !markdownResult) object.src", ["test/unit/report-button.test.ts", "test/unit/phase5c.test.ts"]],
  ["P3 a <show> .md has no report kind", "src/core/page-preview.ts", "(markdownResult || button)) object.report", "button) object.report", ["test/unit/markdown-preview.test.ts", "test/unit/report-button.test.ts"]],
  ["P4 report kind always html", "src/core/page-preview.ts", "object.report = markdownResult ? \"md\" : \"html\";", "object.report = \"html\";", ["test/unit/report-button.test.ts", "test/unit/markdown-preview.test.ts", "test/unit/phase5c.test.ts"]],
  ["P5 a missing file gets a report kind", "src/core/page-preview.ts", "if (exists && isArtifactResult(file) && (markdownResult || button)) object.report", "if ((markdownResult || button)) object.report", ["test/unit/report-button.test.ts"]],
  ["P6 linkedCards makes previews", "src/core/page-preview.ts", "cards.push(cardData(JSON.stringify({ path: file, title: match[1]!.trim() }), true));", "cards.push(cardData(JSON.stringify({ path: file, title: match[1]!.trim() })));", ["test/unit/report-button.test.ts", "test/unit/phase5c.test.ts"]],
  ["R1 every user click on a local .html previews", "src/main/report-preview.ts", "if (link.report && link.source === \"user\" && isLocalHtml(link.url)) return \"preview\";", "if (link.source === \"user\" && isLocalHtml(link.url)) return \"preview\";", ["test/unit/report-button.test.ts", "test/unit/report-preview.test.ts"]],
  ["R2 a component report reaches the view", "src/main/report-preview.ts", "link.report && link.source === \"user\" && isLocalHtml", "link.report && isLocalHtml", ["test/unit/report-button.test.ts"]],
  ["R3 report previews any link", "src/main/report-preview.ts", "&& isLocalHtml(link.url)) return \"preview\";", ") return \"preview\";", ["test/unit/report-button.test.ts"]],
  ["R4 isLocalHtml takes any file", "src/main/report-preview.ts", "return !!path && HTML.test(path);", "return !!path;", ["test/unit/report-button.test.ts"]],
  ["M1 main lets a component report through", "src/main/main.ts", "  if (report && source !== \"user\") throw", "  if (false) throw", ["test/unit/report-button.test.ts"]],
  ["M2 main drops report", "src/main/main.ts", "sender,cmd.report===true);", "sender,false);", ["test/unit/report-button.test.ts"]],
  ["C1 ChatFrame sends a component's openReport", "src/renderer/chat-frame/ChatFrame.tsx", "if (chat && message.linkSource === \"user\" && typeof action.url", "if (chat && typeof action.url", ["test/unit/report-button.test.ts"]],
  ["C2 ChatFrame sends the shim's source", "src/renderer/chat-frame/ChatFrame.tsx", "report: true, source: \"user\", botId", "report: true, source: message.linkSource === \"user\" ? \"user\" : \"component\", botId", ["test/unit/report-button.test.ts"]],
  ["S1 shim never marks openReport user", "src/renderer/chat-frame/shim.ts", "(value?.type === \"openURL\" || value?.type === \"openReport\") && userLink", "value?.type === \"openURL\" && userLink", ["test/unit/report-button.test.ts"]],
  ["W1 an entry with src becomes a button", "../Web/src/report-button.ts", " && typeof data.src !== \"string\"", "", ["test/unit/report-button-chat.test.ts"]],
  ["W2 any report kind is a button", "../Web/src/report-button.ts", "(data.report === \"md\" || data.report === \"html\")", "!!data.report", ["test/unit/report-button-chat.test.ts"]],
  ["W3 a missing report gets a button", "../Web/src/report-button.ts", "data.missing === true || ", "", ["test/unit/report-button-chat.test.ts"]],
  ["W4 a button with no URL", "../Web/src/report-button.ts", " || typeof data.url !== \"string\" || !data.url) return null;", ") return null;", ["test/unit/report-button-chat.test.ts"]],
  ["W5 a blank title is kept", "../Web/src/report-button.ts", "typeof data.title === \"string\" && data.title.trim() ? data.title : name", "typeof data.title === \"string\" ? data.title : name", ["test/unit/report-button-chat.test.ts"]],
  ["W6 the file name shown twice", "../Web/src/report-button.ts", "if (card.name && card.name !== card.title) {", "if (card.name) {", ["test/unit/report-button-chat.test.ts"]],
  ["W7 the button has no data-url (shim cannot see the press)", "../Web/src/report-button.ts", "open.dataset.url = card.url;", "", ["test/unit/report-button-chat.test.ts"]],
  ["W8 the button sends openURL", "../Web/src/report-button.ts", "post({ type: \"openReport\"", "post({ type: \"openURL\"", ["test/unit/report-button-chat.test.ts"]],
  ["MB1 a report entry also draws the component", "../Web/src/message-body.ts", "if (button) bubble.append(reportCard(button));\n      return;", "if (button) bubble.append(reportCard(button));", ["test/unit/report-button-chat.test.ts"]],
  ["MB2 report entries are not recognised", "../Web/src/message-body.ts", "if (isReportEntry(preview.data)) {", "if (false) {", ["test/unit/report-button-chat.test.ts"]],
  ["MB3 notices and users fold too", "../Web/src/message-body.ts", "message.role === \"bot\" ? longReply(", "true ? longReply(", ["test/unit/long-reply.test.ts"]],
  ["L1 no character limit", "../Web/src/long-reply.ts", "text.length > LONG_REPLY_CHARS || ", "", ["test/unit/long-reply.test.ts"]],
  ["L2 no line limit", "../Web/src/long-reply.ts", " || text.split(\"\\n\").length > LONG_REPLY_LINES", "", ["test/unit/long-reply.test.ts"]],
  ["L3 the opened choice is forgotten on redraw", "../Web/src/long-reply.ts", "show(opened.has(messageId));", "show(false);", ["test/unit/long-reply.test.ts"]],
  ["L4 the choice is not kept", "../Web/src/long-reply.ts", "if (open) opened.add(messageId); else opened.delete(messageId);", "", ["test/unit/long-reply.test.ts"]],
  ["L5 unmeasured fold is taken away", "../Web/src/long-reply.ts", "wrap.isConnected && wrap.clientHeight > 0 && ", "", ["test/unit/long-reply.test.ts"]],
  ["V1 Antigravity keeps the old long-result line", "src/core/prompt-arch/fragments/v2.ts", "  \"- Explanation, opinion, reason, how-to, yes/no, or work just started: at most 3 plain sentences, no headings.\",\n  LONG_RESULT,\n);\nconst REPLY_CHOICES", "  \"- Explanation, opinion, reason, how-to, yes/no, or work just started: at most 3 plain sentences, no headings.\",\n  \"- A long result: conclusion in 1–3 sentences, then offer a local page.\",\n);\nconst REPLY_CHOICES", ["test/unit/prompt-arch-v2.test.ts", "test/unit/prompt-matrix.test.ts"]],
  ["V2 the plain-prose exception dropped", "src/core/prompt-arch/fragments/v2.ts", "(the 3-sentence and plain-prose limits do not apply)", "(the 3-sentence limit does not apply)", ["test/unit/prompt-arch-v2.test.ts"]],
  ["V3 comparison claimed again", "src/core/prompt-arch/fragments/v2.ts", "(investigation, report, analysis)", "(investigation, report, comparison)", ["test/unit/prompt-arch-v2.test.ts"]],
  ["VW1 Claude worker sentence dropped", "src/core/prompt-arch/fragments/v2-workers.ts", "blockers. Findings to relay go in your final message, not a .md file.\";", "blockers.\";", ["test/unit/prompt-arch.test.ts", "test/unit/prompt-matrix.test.ts", "test/unit/prompt-arch-v2.test.ts"]],
  ["VW2 exec worker sentence dropped", "src/core/prompt-arch/fragments/v2-workers.ts", " Findings to relay go in your final message, not a .md file.\",\n  \"Use <bot>", "\",\n  \"Use <bot>", ["test/unit/prompt-arch.test.ts", "test/unit/prompt-matrix.test.ts", "test/unit/prompt-arch-v2.test.ts", "test/unit/delegation-prompt-snapshot.test.ts", "test/unit/worktree-cwd.test.ts"]],
  ["A1 agy reminder without the exception", "src/core/agent/agy-acp.ts", " a long result the user asked for or needs is the exception: all of it in the reply, conclusion first, with short headings, lists and tables;", "", ["test/unit/inline-blocks.test.ts"]],
];

const env = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))) as NodeJS.ProcessEnv;

function runVitest(cwd: string, filters: string[]) {
  const out = join(cwd, "mutant-report.json");
  rmSync(out, { force: true });
  const r = spawnSync(process.execPath, [join(desktop, "node_modules/vitest/vitest.mjs"), "run", "--reporter=json", `--outputFile=${out}`, "--maxWorkers=2", ...filters], { cwd, env: env(), encoding: "utf8", timeout: 900_000 });
  let json: any = null;
  try { json = JSON.parse(readFileSync(out, "utf8")); } catch { /* no report */ }
  const failed: string[] = json ? json.testResults.flatMap((f: any) => f.assertionResults.filter((a: any) => a.status === "failed").map((a: any) => a.title)) : [];
  return { code: r.status, total: json?.numTotalTests ?? 0, failed, files: json?.testResults?.length ?? 0, tail: json ? "" : `${r.stdout}\n${r.stderr}`.slice(-1500) };
}

it("batch mutation check", () => {
  const tmp = mkdtempSync(join(tmpdir(), "mut-"));
  try {
    cpSync(root, tmp, { recursive: true, filter: (src) => ![".git", "node_modules", "out", "dist", ".bot", "release"].includes(basename(src)) });
    for (const dir of ["desktop", "Web", ""]) if (existsSync(join(root, dir, "node_modules"))) symlinkSync(join(root, dir, "node_modules"), join(tmp, dir, "node_modules"));
    const cwd = join(tmp, "desktop");
    rmSync(join(cwd, "test/unit/zz-mutation-batch.test.ts"), { force: true });
    const base = runVitest(cwd, ALL);
    console.log(`MUTANT baseline(copy): exit ${base.code}, ${base.files} files, ${base.total} tests, failed ${base.failed.length} ${base.failed.join(" | ")}${base.tail}`);
    if (base.code !== 0 || base.failed.length || base.files < ALL.length) throw new Error("baseline in the copy does not pass: mutation results void");
    const originals = new Map<string, string>();
    let survived = 0;
    for (const [name, file, find, replace, filters] of M) {
      const target = join(cwd, file);
      if (!originals.has(file)) originals.set(file, readFileSync(target, "utf8"));
      const original = originals.get(file)!;
      const n = original.split(find).length - 1;
      if (n !== 1) { console.log(`MUTANT ${name}: PATCH FAILED (found ${n}x)`); continue; }
      writeFileSync(target, original.replace(find, () => replace));
      const r = runVitest(cwd, filters);
      writeFileSync(target, original);
      const verdict = r.total === 0 ? "NOT EVALUATED" : r.failed.length ? "KILLED" : r.code === 0 ? "SURVIVED" : "KILLED(exit only)";
      if (verdict === "SURVIVED") survived += 1;
      console.log(`MUTANT ${name}: ${verdict} (${r.total} tests, failed ${r.failed.length}: ${r.failed.slice(0, 3).join(" | ")})${r.tail}`);
    }
    console.log(`MUTANT summary: ${M.length} mutants, ${survived} survived`);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}, 3_300_000);
