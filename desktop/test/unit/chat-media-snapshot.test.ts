// A bot that redraws the same picture file and names it in each reply (DaFaJi's training plot at
// .bot/artifacts/n46_wide_training.png). User decision 2026-12-15: Botling keeps no copy of a posted
// file, so every reply shows the file as it is now (an old line plays the new version), and no
// `line-media` folder is made. Each reply still asks under a URL of its own, so the page never shows a
// picture it loaded for another reply before the file changed.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { CoreHarness, MAIN } from "../core-harness";
import { tempDir, until } from "../helpers";
import { localMediaSource } from "../../src/contract/attachment-url";
import { renderMarkdown, setMediaSource } from "../../../Web/src/markdown";

it("serves every reply the picture as it is now, and keeps no copy", async () => {
  const dir = tempDir("chat-media-snapshot");
  const plot = join(dir, "n46_wide_training.png");
  const url = pathToFileURL(plot).href;
  const cli = join(dir, "plot-cli.mjs");
  writeFileSync(cli, `import {createInterface} from 'node:readline';
const out = x => process.stdout.write(JSON.stringify(x)+'\\n');
out({type:'system',subtype:'init',session_id:'plot-session',tools:[],model:'fake'});
createInterface({input:process.stdin}).on('line', line => {
  const x=JSON.parse(line);
  if(x.type==='control_request' && x.request?.subtype==='initialize') out({type:'control_response',response:{subtype:'success',request_id:x.request_id,response:{}}});
  if(x.type!=='user')return;
  out({type:'assistant',message:{content:[{type:'text',text:${JSON.stringify(`New plot: ![plot](${url})`)}}]}});
  out({type:'result',subtype:'success',is_error:false,result:${JSON.stringify(`New plot: ![plot](${url})`)},session_id:'plot-session',total_cost_usd:0});
});`);
  const core = new CoreHarness(dir, { BOTLING_FAKE_CLI: cli, BOTLING_UPDATE_PENDING: "", BOTLING_IMPORT_FROM: "" });
  try {
    writeFileSync(plot, "iteration 217");
    await core.call({ type: "chat.send", botId: MAIN, text: "plot it" });
    await until(() => core.of("turn.finished").length === 1);
    writeFileSync(plot, "iteration 231");
    await core.call({ type: "chat.send", botId: MAIN, text: "plot it again" });
    await until(() => core.of("turn.finished").length === 2);
    const replies = (await core.chat()).messages.filter((message: any) => message.role === "bot" && message.text.includes(url));
    expect(replies).toHaveLength(2);
    const [first, second] = replies.map((message: any) => message.id as string);
    const served = async (line?: string) => {
      const answer = await core.call({ type: "attachment.file", botId: MAIN, ref: url, ...(line ? { line } : {}) }) as { path: string };
      return readFileSync(answer.path, "utf8");
    };
    expect(await served(second)).toBe("iteration 231");
    expect(await served(first)).toBe("iteration 231");
    // Without a line (older pages), the file as it is now.
    expect(await served()).toBe("iteration 231");
    // The chat frame asks for each reply's picture by a URL of its own.
    expect(localMediaSource(MAIN, url, first)).not.toBe(localMediaSource(MAIN, url, second));
    // A path no line names stays refused, with or without a line.
    await expect(core.call({ type: "attachment.file", botId: MAIN, ref: pathToFileURL(join(dir, "other.png")).href, line: first! })).rejects.toThrow("not_found");
  } finally { await core.kill("SIGKILL"); }
  // No copy anywhere under the app's data (the old store kept them in `line-media`).
  const walk = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? [entry.name, ...walk(join(folder, entry.name))] : [entry.name]);
  expect(walk(dir)).not.toContain("line-media");
});

it("renders a reply's pictures with its line, so two replies naming one path load different URLs", () => {
  setMediaSource((url, line) => localMediaSource("B", url, line));
  try {
    const text = "![plot](file:///Users/me/p/.bot/artifacts/n46_wide_training.png)";
    const src = (html: string) => /<img[^>]* src="([^"]+)"/.exec(html)?.[1];
    const a = src(renderMarkdown(text, "LINE-A")), b = src(renderMarkdown(text, "LINE-B"));
    expect(a).toMatch(/^botling-chat:\/\/chat\/attachment\/B\/.+\/n46_wide_training\.png\?line=LINE-A$/);
    expect(b).not.toBe(a);
    // The bot's own URL stays on the element (open / reveal use it).
    expect(renderMarkdown(text, "LINE-A")).toContain('data-url="file:///Users/me/p/.bot/artifacts/n46_wide_training.png"');
  } finally { setMediaSource((url) => url); }
});
