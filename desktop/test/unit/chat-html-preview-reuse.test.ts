// html_render attaches a preview of this turn by the `preview` code html_preview returned, so the HTML is not sent twice.
import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { previewChatHtml } from "../../src/core/app-tools/html-preview";
import { attachHtmlRender, readHtmlRender, renderDocument } from "../../src/core/app-tools/html-render";
import type { Bot } from "../../src/core/bot";
import type { BotContext } from "../../src/core/bot/context";
import { BotHead } from "../../src/core/bot/head";
import { HtmlDrafts } from "../../src/core/bot/html-drafts";
import { TurnControl } from "../../src/core/bot/turn-control";
import type { AgentHead, BotOptions, Turn } from "../../src/core/bot/types";
import { newId, toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

vi.mock("../../src/core/app-tools/html-preview", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/core/app-tools/html-preview")>(),
  previewChatHtml: vi.fn(),
}));

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** What the browser would answer: the document really built from the html, at the given height. */
function drawn(height = 300, pageErrors: string[] = []) {
  vi.mocked(previewChatHtml).mockImplementation(async input => ({
    document: renderDocument(input as { html: string }), metadata: { contentHeight: height, pageErrors },
  }) as never);
}

function bot(origin: Turn["origin"] = "user") {
  const directory = tempDir("chat-html-preview-reuse");
  dirs.push(directory);
  const head = fake<AgentHead>({ running: true });
  const newTurn = () => fake<Turn>({ id: newId(), head, open: true, origin, messageId: newId(), record: undefined, steps: [] });
  const host = fake<Bot>({ readOnly: false, shuttingDown: false, turn: newTurn(), changed: vi.fn(), emitSteps: vi.fn(),
    botTool: vi.fn(async () => "drawn for the worker") });
  const owner = fake<Bot>({ store: fake<Bot["store"]>({ directory }) });
  const subject = new BotHead(host, fake<BotContext>({ owner, options: fake<BotOptions>({}) }));
  subject.attach(head);
  vi.spyOn(subject, "place").mockImplementation((turn, ref) => (turn.record = {
    id: turn.messageId, role: "bot", text: "", date: toSwiftDate(), htmlRenders: ref ? [ref] : [] } satisfies ChatRecord));
  const call = (name: "html_preview" | "html_render", args: object) =>
    subject["botTool"](head, name, args as Record<string, unknown>, "coordinator");
  const preview = async (input: object) => (await call("html_preview", input) as { metadata: { preview?: string } }).metadata.preview;
  const render = (requestId: string, more: object) => call("html_render", { requestId, title: "Counts", ...more }) as Promise<{ id: string; height?: number }>;
  const stored = (id: string) => Buffer.from(readHtmlRender(directory, host.turn!.messageId, id)!, "base64").toString("utf8");
  const nextTurn = () => { Object.assign(host, { turn: newTurn() }); };
  return { host, preview, render, stored, nextTurn, call, drafts: () => host.turn!.drafts?.view() ?? [] };
}

const chart = (name: string) => `<svg><text>${name}</text></svg>`;

it("attaches exactly the previewed document, at its measured height unless one is given", async () => {
  drawn(432.4);
  const { preview, render, stored, call, drafts } = bot();
  const code = await preview({ html: chart("a") });
  expect(code).toMatch(/^pv-[0-9a-f]{12}$/);
  const ref = await render("a", { preview: code });
  expect(stored(ref.id)).toBe(renderDocument(chart("a")));
  expect(ref.height).toBe(432);
  expect(drafts()).toMatchObject([{ adoptedBy: ref.id }]);
  expect((await render("b", { preview: code, height: 200 })).height).toBe(200);
  // html and file attach as before, with no height of their own.
  expect(await call("html_render", { requestId: "c", title: "Counts", html: chart("c") })).not.toHaveProperty("height");
});

it("takes exactly one of preview, html and file", async () => {
  drawn();
  const { preview, render } = bot();
  const code = await preview({ html: chart("a") });
  const one = /exactly one of preview \(a code from html_preview\), html \(inline HTML\) or file/;
  for (const more of [{}, { preview: code, html: chart("a") }]) await expect(render("a", more)).rejects.toThrow(one);
  // With a file the head would first resolve the bot's folders, which this harness has none of.
  const unused = tempDir("chat-html-preview-sources");
  dirs.push(unused);
  expect(() => attachHtmlRender(unused, "reply", [], { requestId: "a", title: "A", preview: code, file: "/tmp/x.html" })).toThrow(one);
});

it("refuses an unknown code, another turn's and another bot's", async () => {
  drawn();
  const one = bot();
  const other = bot();
  const code = await one.preview({ html: chart("a") });
  const refused = /Unknown or expired preview code.*Pass html or file/;
  await expect(one.render("a", { preview: "pv-000000000000" })).rejects.toThrow(refused);
  await expect(other.render("a", { preview: code })).rejects.toThrow(refused);
  other.nextTurn();
  await other.preview({ html: chart("b") });
  await expect(other.render("a", { preview: code })).rejects.toThrow(refused);
  one.nextTurn();
  await expect(one.render("a", { preview: code })).rejects.toThrow(refused);
});

it("hands each attachment the draft of its own preview", async () => {
  drawn();
  const { preview, render, drafts } = bot();
  // Previewed in parallel, so both have a draft.
  const [a, b] = await Promise.all([preview({ html: chart("a") }), preview({ html: chart("b") })]);
  const [first, second] = drafts();
  const refB = await render("b", { preview: b });
  const refA = await render("a", { preview: a });
  expect(drafts()).toMatchObject([{ slot: first!.slot, adoptedBy: refA.id }, { slot: second!.slot, adoptedBy: refB.id }]);
});

it("does not take over a newer chart's draft with an older preview", async () => {
  drawn();
  const { preview, render, drafts } = bot();
  // One after the other: the second replaced the first one's draft.
  const a = await preview({ html: chart("a") });
  const b = await preview({ html: chart("b") });
  await render("a", { preview: a });
  expect(drafts()[0]).not.toHaveProperty("adoptedBy");
  const refB = await render("b", { preview: b });
  expect(drafts()).toMatchObject([{ adoptedBy: refB.id }]);
});

it("answers a retried requestId once", async () => {
  drawn();
  const { host, preview, render } = bot();
  const code = await preview({ html: chart("a") });
  const ref = await render("a", { preview: code });
  expect(await render("a", { preview: code })).toEqual(ref);
  expect(host.turn!.record!.htmlRenders).toHaveLength(1);
  await expect(render("a", { preview: await preview({ html: chart("b") }) })).rejects.toThrow(/Reuse requestId/);
});

it("gives a background turn a code though it draws no draft", async () => {
  drawn();
  const { preview, render, stored, drafts } = bot("background");
  const code = await preview({ html: chart("a") });
  expect(drafts()).toEqual([]);
  expect(stored((await render("a", { preview: code })).id)).toBe(renderDocument(chart("a")));
});

it("gives no code for a preview with page errors", async () => {
  drawn(300, ["boom"]);
  expect(await bot().preview({ html: chart("a") })).toBeUndefined();
});

it.each(["done", "stopped", "failed"] as const)("lets go of the previews when the turn ends %s", async status => {
  drawn();
  const { host, preview } = bot();
  const code = (await preview({ html: chart("a") }))!;
  const turn = host.turn!;
  Object.assign(turn, { resolve: vi.fn() });
  expect(turn.drafts!.kept(code)).toBeDefined();
  new TurnControl(host, fake<BotContext>({})).settle(turn, status);
  expect(turn.drafts!.kept(code)).toBeUndefined();
});

it("keeps a bounded number of previews, and none after the turn's end", () => {
  const drafts = new HtmlDrafts();
  const codes = Array.from({ length: 17 }, (_, i) => drafts.keep({ html: "x" }, { document: `d${i}`, contentHeight: 100, pageErrors: [] })!);
  expect(new Set(codes).size).toBe(17);
  expect(drafts.kept(codes[0]!)).toBeUndefined();
  expect(drafts.kept(codes[16]!)).toMatchObject({ document: "d16", height: 100 });
  drafts.forget();
  expect(drafts.kept(codes[16]!)).toBeUndefined();
});

it("attaches a file preview as previewed, without reading the file again", () => {
  const directory = tempDir("chat-html-preview-file");
  dirs.push(directory);
  const document = renderDocument(chart("kept"));
  const ref = attachHtmlRender(directory, "reply", [], { requestId: "a", title: "A", preview: "pv-1" }, undefined,
    { preview: () => ({ document, height: 90, file: "/gone/a.html" }) });
  expect(Buffer.from(readHtmlRender(directory, "reply", ref.id)!, "base64").toString("utf8")).toBe(document);
  expect(ref.height).toBe(90);
});
