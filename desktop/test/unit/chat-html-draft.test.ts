// A card is shown as soon as html_preview succeeds: a draft that lives only in the running turn (html-drafts.ts).
import { rmSync, readdirSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { BotView, Event, MessageView } from "../../src/contract";
import type { ChatView } from "../../src/contract/workspace-view";
import { Event as ContractEvent } from "../../src/contract";
import { apply } from "../../src/contract/workspace-view";
import { previewChatHtml } from "../../src/core/app-tools/html-preview";
import { renderDocument } from "../../src/core/app-tools/html-render";
import type { Bot } from "../../src/core/bot";
import type { BotContext } from "../../src/core/bot/context";
import { BotHead } from "../../src/core/bot/head";
import { HtmlDrafts } from "../../src/core/bot/html-drafts";
import type { AgentHead, BotOptions, Turn } from "../../src/core/bot/types";
import { newId, toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { chatState } from "../../src/renderer/payload";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

vi.mock("../../src/core/app-tools/html-preview", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/core/app-tools/html-preview")>(),
  previewChatHtml: vi.fn(),
}));

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const shot = (document: string, pageErrors: string[] = []) => ({ document, contentHeight: 300, pageErrors });
const preview = (drafts: HtmlDrafts, input: { file?: string; html?: string }, document: string, started = drafts.start()) =>
  drafts.preview("reply", input, started, shot(document));
const slots = (drafts: HtmlDrafts) => drafts.view().map(({ slot, adoptedBy }) => `${slot}${adoptedBy ? "+" : ""}`);

it("replaces the draft of the same file in place, under a new id", () => {
  const drafts = new HtmlDrafts();
  expect(preview(drafts, { file: "/w/a.html" }, "v1")).toBe(true);
  const [first] = drafts.view();
  expect(first).toMatchObject({ title: "a", height: 300, id: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(preview(drafts, { file: "/w/./a.html" }, "v2")).toBe(true);
  const [second, ...rest] = drafts.view();
  expect(rest).toEqual([]);
  expect(second!.slot).toBe(first!.slot);
  expect(second!.id).not.toBe(first!.id);
  expect(Buffer.from(drafts.html(second!.id)!, "base64").toString()).toBe("v2");
  expect(drafts.html(first!.id)).toBeNull();
});

it("shows nothing for a preview with page errors, and keeps what was shown", () => {
  const drafts = new HtmlDrafts();
  expect(drafts.preview("reply", { file: "/w/a.html" }, drafts.start(), shot("v1", ["boom"]))).toBe(false);
  expect(drafts.view()).toEqual([]);
  preview(drafts, { file: "/w/a.html" }, "v1");
  expect(drafts.preview("reply", { file: "/w/a.html" }, drafts.start(), shot("v2", ["boom"]))).toBe(false);
  expect(drafts.view()).toHaveLength(1);
});

it("keeps inline charts previewed in parallel apart, and lets a later inline preview replace an earlier one", () => {
  const drafts = new HtmlDrafts();
  const first = drafts.start();
  const second = drafts.start();
  drafts.preview("reply", { html: "a" }, second, shot("a"));
  drafts.preview("reply", { html: "b" }, first, shot("b"));
  expect(drafts.view()).toHaveLength(2);
  // Started after both finished: the model changed the latest one.
  preview(drafts, { html: "b2" }, "b2");
  expect(slots(drafts)).toHaveLength(2);
  expect(drafts.view().map(ref => Buffer.from(drafts.html(ref.id)!, "base64").toString()).sort()).toEqual(["a", "b2"]);
});

it("lets html_render take over by file, by same document, or else the latest inline draft", () => {
  const drafts = new HtmlDrafts();
  const [s1, s2] = [drafts.start(), drafts.start()];
  drafts.preview("reply", { file: "/w/a.html" }, s1, shot("file"));
  drafts.preview("reply", { html: "x" }, s2, shot("inline"));
  expect(drafts.adopt({ file: "/w/a.html" }, "file changed since", "r1")).toBe(true);
  expect(drafts.view().find(ref => ref.adoptedBy === "r1")?.title).toBe("a");
  expect(drafts.adopt({ html: "x, edited" }, "edited", "r2")).toBe(true);
  expect(drafts.view().every(ref => ref.adoptedBy)).toBe(true);
  // A preview after the card was attached shows no second copy of it.
  expect(preview(drafts, { file: "/w/a.html" }, "later")).toBe(false);
  expect(preview(drafts, { html: "x, edited" }, "edited")).toBe(false);
  // An unrelated file that was never previewed takes no draft.
  preview(drafts, { html: "y" }, "other");
  expect(drafts.adopt({ file: "/w/never.html" }, "never", "r3")).toBe(false);
  expect(drafts.adopt({ file: "/w/copy.html" }, "other", "r4")).toBe(true);
});

function running(origin: Turn["origin"] = "user") {
  const directory = tempDir("chat-html-draft");
  dirs.push(directory);
  const head = fake<AgentHead>({ running: true });
  const turn = fake<Turn>({ id: "turn", head, open: true, origin, messageId: newId(), record: undefined, steps: [] });
  const order: string[] = [];
  const emitSteps = vi.fn(() => { order.push("steps"); });
  const changed = vi.fn();
  const host = fake<Bot>({ readOnly: false, shuttingDown: false, turn, changed, emitSteps,
    botTool: vi.fn(async () => "drawn for the worker") });
  const owner = fake<Bot>({ store: fake<Bot["store"]>({ directory }) });
  const subject = new BotHead(host, fake<BotContext>({ owner, options: fake<BotOptions>({}) }));
  subject.attach(head);
  const place = vi.spyOn(subject, "place").mockImplementation((_turn, ref) => {
    order.push("record");
    return { id: turn.messageId, role: "bot", text: "", date: toSwiftDate(), htmlRenders: ref ? [ref] : [] } satisfies ChatRecord;
  });
  const call = (name: "html_preview" | "html_render", args: object, caller: "coordinator" | "worker" = "coordinator") =>
    subject["botTool"](head, name, args as Record<string, unknown>, caller);
  return { directory, turn, call, emitSteps, place, order };
}

const html = "<svg><text>First chart</text></svg>";

it("puts a successful preview on the running turn, writes nothing, and hands the model the same result", async () => {
  const output = { document: renderDocument(html), metadata: { contentHeight: 120, pageErrors: [] as string[] } };
  vi.mocked(previewChatHtml).mockResolvedValue(output as never);
  const { directory, turn, call, emitSteps, place, order } = running();
  await expect(call("html_preview", { html })).resolves.toBe(output);
  expect(emitSteps).toHaveBeenCalledOnce();
  expect(turn.drafts?.view()).toHaveLength(1);
  expect(readdirSync(directory)).toEqual([]);
  expect(place).not.toHaveBeenCalled();
  // html_render takes it over; the page learns of the take-over before the line with the card.
  order.length = 0;
  const ref = await call("html_render", { requestId: "c", title: "Counts", html }) as { id: string };
  expect(turn.drafts?.view()).toMatchObject([{ adoptedBy: ref.id }]);
  expect(order).toEqual(["steps", "record"]);
});

it.each(["worker", "tidy", "background"] as const)("draws no draft for a %s preview", async condition => {
  vi.mocked(previewChatHtml).mockResolvedValue({ document: "d", metadata: { contentHeight: 1, pageErrors: [] } } as never);
  const { turn, call, emitSteps } = running(condition === "worker" ? "user" : condition);
  await call("html_preview", { html }, condition === "worker" ? "worker" : "coordinator").catch(() => undefined);
  expect(turn.drafts?.view() ?? []).toEqual([]);
  expect(emitSteps).not.toHaveBeenCalled();
});

it("draws no draft when the preview fails", async () => {
  vi.mocked(previewChatHtml).mockRejectedValue(new Error("Preview timed out."));
  const { turn, call, emitSteps } = running();
  await expect(call("html_preview", { html })).rejects.toThrow("timed out");
  expect(turn.drafts?.view() ?? []).toEqual([]);
  expect(emitSteps).not.toHaveBeenCalled();
});

const bot: BotView = { id: "B", name: "blog", role: "manager", avatar: "square", folder: "/w", phase: "awake", working: true, approvals: 0, unread: 0, subagents: 0, problem: null, heads: ["claude"], job: null, subagentRows: [] };
const draft = { id: "a".repeat(64), title: "Counts", height: 200, slot: "p1" };
const chatWith = (messages: MessageView[], drafts = [draft] as Extract<Event, { type: "turn.steps" }>["drafts"]): ChatView => ({
  botId: "B", messages, running: { turnId: "t", messageId: "r" }, live: [],
  runs: [{ turnId: "t", messageId: "r", live: [], drafts }],
});
const shown = (chat: ChatView) => chatState(bot, chat).state.messages.map(({ id, text, htmlRenders }) => ({ id, text, htmlRenders }));

it("shows a draft on the reply in progress before it has words, and nowhere once the run is over", () => {
  expect(shown(chatWith([]))).toEqual([{ id: "r", text: "", htmlRenders: [{ ...draft, draft: true }] }]);
  const line: MessageView = { id: "r", role: "bot", text: "Looking", time: new Date(0).toISOString(), state: "streaming" };
  expect(shown(chatWith([line]))).toEqual([{ id: "r", text: "Looking", htmlRenders: [{ ...draft, draft: true }] }]);
  expect(shown({ botId: "B", messages: [], running: null, live: [], runs: [] })).toEqual([]);
});

it("gives the attached card the slot of its draft, and never draws both", () => {
  const ref = { id: "b".repeat(64), title: "Counts" };
  const adopted = [{ ...draft, adoptedBy: ref.id }];
  const line: MessageView = { id: "r", role: "bot", text: "", time: new Date(0).toISOString(), state: "streaming" };
  // The take-over arrives first: the draft stays until the line carries the card, even before there is a line.
  expect(shown(chatWith([], adopted))[0]!.htmlRenders).toEqual([{ ...draft, draft: true }]);
  expect(shown(chatWith([line], adopted))[0]!.htmlRenders).toEqual([{ ...draft, draft: true }]);
  expect(shown(chatWith([{ ...line, htmlRenders: [ref] }], adopted))[0]!.htmlRenders).toEqual([{ ...ref, slot: "p1" }]);
});

it("carries drafts with a turn's steps, and leaves them alone when a steps event names none", () => {
  const event = { type: "turn.steps", botId: "B", turnId: "t", messageId: "r", steps: [], drafts: [draft] } as const;
  expect(ContractEvent.safeParse(event).success).toBe(true);
  const view = { bots: [], chat: chatWith([], []) } as never;
  const after = apply(view, event as never) as unknown as { chat: ChatView };
  expect(after.chat.runs![0]!.drafts).toEqual([draft]);
  const { drafts: _none, ...bare } = event;
  expect((apply(after as never, bare as never) as unknown as { chat: ChatView }).chat.runs![0]!.drafts).toEqual([draft]);
});
