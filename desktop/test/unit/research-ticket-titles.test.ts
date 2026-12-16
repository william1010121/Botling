import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "../helpers";
import { createTicket, listTickets, saveModelTitle, setTitle } from "../../builtin-plugins/botling.tickets/src/store";
import { shownTitle } from "../../builtin-plugins/botling.tickets/src/model";
import { TITLE_MODEL, Titler, cleanTitle, codexTitle, titleArguments, titlePrompt } from "../../builtin-plugins/botling.tickets/src/title";

const submission = (text: string, parentId: string | null = null) =>
  ({ requestId: randomUUID(), text, type: "不懂的問題" as const, parentId });
const LONG = "現在 Method B 到底有沒有機會換成一個更好的。我覺得我想要先有一個結論嗎。就是現在感覺好像有做一個 L1？";

it("a new ticket and its sub-ticket get a short model title; the tree shows it and keeps the question's words", async () => {
  const folder = tempDir("ticket-titles");
  const parent = await createTicket(folder, submission(LONG));
  const child = await createTicket(folder, submission("那這樣的話。應該有機會就是可以換成不同的加權方式嗎。", parent.id));
  const prompts: string[] = [];
  const titler = new Titler(async prompt => { prompts.push(prompt); return prompts.length === 1 ? "Method B 換對齊方法的可行性" : "信心加權方式的替代方案"; });
  await titler.want(folder, listTickets(folder));
  const [one, two] = listTickets(folder);
  expect(one!.title).toEqual({ text: "Method B 換對齊方法的可行性", by: "model" });
  expect(two!.title).toEqual({ text: "信心加權方式的替代方案", by: "model" });
  expect(shownTitle(one!)).toBe("Method B 換對齊方法的可行性");
  // The question's own words stay as they were (Q1, the tooltip), and a title is no activity of the ticket.
  expect(one!.text).toBe(LONG);
  expect(one!.updatedAt).toBe(parent.updatedAt);
  expect(prompts[0]).toContain(LONG);
  // A sub-ticket's prompt names the ticket it came from.
  expect(prompts[1]).toContain("Method B 換對齊方法的可行性");
  // A ticket with a title is never asked about again.
  await titler.want(folder, listTickets(folder));
  expect(prompts).toHaveLength(2);
  void child;
});

it("a failed or unusable answer leaves no title: the tree shows the question's words, and the ticket is asked once per run", async () => {
  const folder = tempDir("ticket-titles");
  await createTicket(folder, submission(LONG));
  await createTicket(folder, submission("第二張工單的問題"));
  let calls = 0;
  const titler = new Titler(async () => {
    calls++;
    if (calls === 1) throw new Error("timeout");
    return "第一行\n第二行";
  });
  await titler.want(folder, listTickets(folder));
  for (const ticket of listTickets(folder)) {
    expect(ticket.title).toBeUndefined();
    expect(shownTitle(ticket)).toBe(ticket.text);
  }
  await titler.want(folder, listTickets(folder));
  expect(calls).toBe(2);
});

it("a title the user set is never replaced by the model, also when the user renames during the model call", async () => {
  const folder = tempDir("ticket-titles");
  const ticket = await createTicket(folder, submission(LONG));
  await setTitle(folder, ticket.id, "我自己的標題");
  await expect(saveModelTitle(folder, ticket.id, "模型標題")).resolves.toMatchObject({ title: { text: "我自己的標題", by: "user" } });
  let asked = 0;
  await new Titler(async () => { asked++; return "模型標題"; }).want(folder, listTickets(folder));
  expect(asked).toBe(0);

  const other = await createTicket(folder, submission("另一個問題"));
  let answer: ((title: string) => void) | undefined;
  const titler = new Titler(() => new Promise<string>(resolve => { answer = resolve; }));
  const done = titler.want(folder, listTickets(folder));
  await new Promise<void>(resolve => { const wait = () => answer ? resolve() : setImmediate(wait); wait(); });
  await setTitle(folder, other.id, "使用者改的");
  answer!("模型標題");
  await done;
  expect(listTickets(folder).find(row => row.id === other.id)!.title).toEqual({ text: "使用者改的", by: "user" });
});

it("a user title can replace a model title, and an invalid title is refused", async () => {
  const folder = tempDir("ticket-titles");
  const ticket = await createTicket(folder, submission(LONG));
  await saveModelTitle(folder, ticket.id, "模型標題");
  await expect(setTitle(folder, ticket.id, "  使用者標題 ")).resolves.toMatchObject({ title: { text: "使用者標題", by: "user" } });
  await expect(setTitle(folder, ticket.id, "")).rejects.toThrow();
  await expect(setTitle(folder, ticket.id, "兩\n行")).rejects.toThrow();
});

it("saveModelTitle refuses an invalid title and leaves the ticket file readable and untitled", async () => {
  const folder = tempDir("ticket-titles");
  const ticket = await createTicket(folder, submission(LONG));
  await expect(saveModelTitle(folder, ticket.id, "長".repeat(41))).rejects.toThrow();
  await expect(saveModelTitle(folder, ticket.id, "a\nb")).rejects.toThrow();
  await expect(saveModelTitle(folder, ticket.id, "")).rejects.toThrow();
  const [row] = listTickets(folder);
  expect(row!.id).toBe(ticket.id);
  expect(row!.title).toBeUndefined();
});

it("cleanTitle keeps one short line and refuses the rest", () => {
  expect(cleanTitle(" 「Method B 的可行性」。 ")).toBe("Method B 的可行性");
  expect(() => cleanTitle("")).toThrow();
  expect(() => cleanTitle("a\nb")).toThrow();
  expect(() => cleanTitle("長".repeat(41))).toThrow();
  expect(() => cleanTitle(42)).toThrow();
});

it("the title call is an isolated, read-only, ephemeral codex exec of luna at low effort with no tools", () => {
  expect(TITLE_MODEL).toBe("gpt-6-luna");
  const args = titleArguments("/tmp/x", TITLE_MODEL, "PROMPT");
  expect(args.slice(0, 1)).toEqual(["exec"]);
  for (const flag of ["--ignore-user-config", "--ephemeral", "--skip-git-repo-check"]) expect(args).toContain(flag);
  expect(args.join(" ")).toContain("--sandbox read-only");
  expect(args.join(" ")).toContain("--model gpt-6-luna");
  expect(args).toContain(`model_reasoning_effort="low"`);
  for (const tool of ["shell_tool", "unified_exec", "multi_agent", "plugins", "hooks"]) expect(args.join(" ")).toContain("--disable " + tool);
  expect(args.at(-1)).toContain("PROMPT");
  expect(titlePrompt("問題", "母工單")).toContain("母工單");
});

it("codexTitle reads the title the CLI wrote, and fails when the turn used a tool or did not complete", async () => {
  const dir = tempDir("ticket-titles");
  const script = join(dir, "fake-codex.mjs");
  writeFileSync(script, `
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const out = args[args.indexOf("--output-last-message") + 1];
const tool = args.at(-1).includes("TOOL");
writeFileSync(out, JSON.stringify({ title: "假模型標題" }));
if (tool) console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution" } }));
if (!args.at(-1).includes("NOEND")) console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
`);
  const cli = { file: process.execPath, args: [script], env: {} };
  await expect(codexTitle(cli)("問題")).resolves.toBe("假模型標題");
  await expect(codexTitle(cli)("TOOL")).rejects.toThrow();
  // The answer file is there and the CLI exits 0, but the turn never completed: no title.
  await expect(codexTitle(cli)("NOEND")).rejects.toThrow("incomplete");
});
