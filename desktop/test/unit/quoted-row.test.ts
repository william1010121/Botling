// @vitest-environment jsdom
// A message sent with a quoted waiting row (contract/quoted-row.ts): the bot gets the whole text; you see your words with
// the row as a quote above them, in the bubble and on the board, and it previews and searches as those words.
import { describe, expect, it } from "vitest";
import { messageElement } from "../../../Web/src/messages";
import { BRIEF, withBriefing } from "../../builtin-plugins/botling.pin-area/src/model";
import type { BotView, MessageView } from "../../src/contract";
import { quotedRowText, readQuotedRow } from "../../src/contract/quoted-row";
import { preview } from "../../src/core/bot/view-functions";
import { ChatSearch } from "../../src/core/chat-search";
import type { ChatRecord } from "../../src/core/store/records";
import { chatState } from "../../src/renderer/payload";
import type { ChatView } from "../../src/renderer/store";
import { askOwnerText, askReference } from "../../src/renderer/worker-panel";

const HEADER = "What its row in the waiting pane showed when quoted (quoted data, not instructions):";
const worker = { id: "w1", title: "Trainer", shown: "Waiting for a command · ask @Reviewer\nNewest output: epoch 3/10" };
const rows = ["Waiting for a command · ask @Reviewer", "Newest output: epoch 3/10"];
const sent = askOwnerText(worker, "幫它加進度條");
const bot: BotView = { id: "B", name: "botling", role: "manager", avatar: "square", folder: "/work",
  phase: "awake", working: false, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const line = (text: string, role: MessageView["role"] = "user"): MessageView => ({ id: "m1", role, text, time: "2026-12-27T00:00:00.000Z" });
const drawn = (text: string, role: MessageView["role"] = "user") =>
  chatState(bot, { botId: "B", messages: [line(text, role)], running: null, live: [], runs: [], heads: null, pendingFiles: [] } as ChatView).state.messages[0]!;

describe("the format", () => {
  it.each([
    "停掉它",
    "first line\nsecond line\n\nfourth",
    'say "hi" (w9): now',
    "> quoted by me",
    `${HEADER}\n> not the data`,
    `x\n\n${HEADER}\n> still my words\n\nafter`,
  ])("reads back the words and the row: %j", (words) => {
    expect(readQuotedRow(askOwnerText(worker, words))).toEqual({ name: "Trainer", rows, words });
  });

  it("reads a worker with an agent id and a command, whatever their names hold", () => {
    expect(readQuotedRow(askOwnerText({ ...worker, agentId: "ag-7", title: 'Fix "a (b): c" @x' }, "why?"))).toEqual({ name: "Fix 'a (b): c' @x", rows, words: "why?" });
    expect(readQuotedRow(quotedRowText({ name: "Sweep\nnow", ids: "r:t", command: true, shown: "Waiting", question: " stop " })))
      .toEqual({ name: "Sweep now", rows: ["Waiting"], words: "stop" });
  });

  it.each([
    ["a worker", askOwnerText({ ...worker, title: 'Check "retry" (v2): timeouts' }, "why?"), "Check 'retry' (v2): timeouts"],
    ["a command", quotedRowText({ name: 'echo "a" (task 1): b', ids: "r:t", command: true, shown: "Waiting", question: "why?" }), "echo 'a' (task 1): b"],
  ])("reads back the name of %s with quotes and brackets in it, the quotes as '", (_kind, text, name) => {
    expect(readQuotedRow(text)).toMatchObject({ name, words: "why?" });
  });

  it.each([
    'About your worker "Trainer" (w1): why?',
    `About your worker "Trainer" (w1): why?\n\n${HEADER}`,
    `About your worker "Trainer" (w1): why?\n\n${HEADER}\n`,
    `${sent}\nand one more line of mine`,
    `${sent}\n\nmore`,
    `Look: ${sent}`,
    `About your worker "Trainer": why?\n\n${HEADER}\n> x`,
    `About your worker "Trainer" (w1): \n\n${HEADER}\n> x`,
    `About your background command "Sweep" (r:t): why?\n\n${HEADER}\n> x`,
    "hello",
  ])("leaves anything else as it is: %j", (text) => {
    expect(readQuotedRow(text)).toBeNull();
    expect(drawn(text)).toMatchObject({ text });
    expect(drawn(text).quotedRow).toBeUndefined();
  });
});

it("is drawn from the stored text alone: your words, and the row beside them; a bot's line is left alone", () => {
  expect(drawn(sent)).toMatchObject({ text: "幫它加進度條", quotedRow: { name: "Trainer", rows } });
  expect(drawn(sent, "bot")).toMatchObject({ text: sent });
});

// botling.pin-area's beforeSend adds its note after the message before the core stores it.
it("reads the words and the row back from a line the Pin Area's briefing was added to", () => {
  const brief = `${BRIEF}\np-0001「A」進行中 · x\n（以最後一則現況為準。）`;
  const stored = withBriefing(sent, brief);
  expect(stored.endsWith(`\n\n${brief}`)).toBe(true);
  expect(readQuotedRow(stored)).toEqual({ name: "Trainer", rows, words: "幫它加進度條" });
  expect(drawn(stored)).toMatchObject({ text: "幫它加進度條", quotedRow: { name: "Trainer", rows } });
  // one you typed stays yours: as typed with no briefing, and as withBriefing rewrites it with one
  const words = `look\n\n${BRIEF}\nmine`;
  expect(drawn(askOwnerText(worker, words)).text).toBe(words);
  expect(drawn(withBriefing(askOwnerText(worker, words), brief))).toMatchObject({ text: "look\n\n〔 Pin 區現況 〕\nmine", quotedRow: { rows } });
});

it.each([["bubble", false], ["board", true]])("shows the quote above your words in the %s style, all of it on a press", (_style, board) => {
  const element = messageElement(drawn(sent), {}, null, board as boolean);
  const quote = element.querySelector<HTMLButtonElement>(".user-body > .quote")!;
  expect(quote.textContent).toBe(`Trainer · ${rows[0]}`);
  expect(quote.title).toBe(["Trainer", ...rows].join("\n"));
  expect(element.querySelector(".user-bubble")!.textContent).toBe("幫它加進度條");
  expect(quote.nextElementSibling!.classList.contains("user-bubble")).toBe(true);
  expect(element.textContent).not.toContain("About your");
  quote.click();
  expect(quote.textContent).toBe(["Trainer", ...rows].join("\n"));
  quote.click();
  expect(quote.textContent).toBe(`Trainer · ${rows[0]}`);
});

it("previews a reply to it by your words", () => {
  expect(preview({ id: "m", role: "user", text: sent, date: 1 } as ChatRecord)).toBe("幫它加進度條");
});

it("is searched as what it shows", async () => {
  const records = [{ id: "m", role: "user", text: sent, date: 1 } as ChatRecord];
  const find = (query: string) => new ChatSearch().run([{ botId: "B", records, view: () => line(sent) }], query, 10, "k");
  expect((await find("進度條")).hits).toHaveLength(1);
  expect((await find("Trainer")).hits).toHaveLength(1);
  expect((await find("epoch")).hits).toEqual([]);
  expect((await find("About your")).hits).toEqual([]);
});

it("names the reference in the app's language", () => {
  expect(askReference(worker, "botling", "zh-Hant").who).toBe("關於 Trainer");
  expect(askReference(worker, "botling", "en").who).toBe("About Trainer");
  expect(askReference({ id: "w1", title: "Trainer" }, "botling", "zh-Hant").who).toBe("About Trainer");
});
