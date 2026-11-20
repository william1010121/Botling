// @vitest-environment jsdom
// The summary card in the real chat page (moved from Web/test/catchup.test.ts): the page places it and
// folds the lines (decorations.ts), this plugin's web part draws it (src/group.ts).
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatState, MessageView } from "../../../../Web/src/types";
import { sent } from "../../../../Web/src/bridge";
import { bulletHTML } from "../src/group";
import { CatchUpShelf } from "../src/shelf-view";
import { page } from "../src/page";
import type { CatchUpView } from "../src/types";
import { catchupCSS, chatCSS, line, openPage, withSummaries } from "./page";
const view = (extra: Partial<CatchUpView> = {}): CatchUpView => ({
  key: "k1", ids: ["b", "c", "d", "e"], count: 4, heads: 2, state: "ready",
  bullets: ["Build passed for 51db02f0", "!! Ship before the gap is known?"], model: "gpt-test",
  since: "18:04", until: "18:36", latest: "Claude: Ship now?", ...extra,
});
type Extra = Partial<ChatState> & { intervalSummaries?: CatchUpView[] };
const state = (catchUp: CatchUpView | null, extra: Extra = {}): ChatState => withSummaries({
  botID: "catchup-bot", botName: "Garden", messages: ["a", "b", "c", "d", "e"].map((id) => line(id, id === "a" ? "user" : "bot")),
  working: false, avatar: "face", placeholder: "", replyingTo: null, pendingFiles: [], components: {}, catchUp, ...extra,
});
const retried = (key?: string) => ({ type: "hostCall", plugin: "botling.catchup", method: "retry", params: { botId: "catchup-bot", ...(key ? { key } : {}) } });
const rows = () => [...document.querySelectorAll<HTMLElement>("#messages > .row")];
const order = () => [...document.querySelectorAll<HTMLElement>("#messages > *")].map((el) =>
  el.classList.contains("catchup-head") ? "HEAD" : el.dataset.id ?? "?");

beforeAll(openPage);

describe("catch-up summary", () => {
  it("folds the unread rows behind a card placed before the first, without moving them", () => {
    window.ccb.setState(state(view()));
    const before = rows();
    expect(order()).toEqual(["a", "HEAD", "b", "c", "d", "e"]);
    expect(before.filter((row) => row.classList.contains("decoration-folded")).map((row) => row.dataset.id)).toEqual(["b", "c", "d", "e"]);
    const card = document.querySelector(".catchup-card")!;
    expect(card.getAttribute("aria-label")).toBe("Catch-up summary");
    expect(document.querySelector(".catchup-divider")?.textContent).toBe("4 unread · since 18:04");
    expect(card.querySelector(".catchup-meta")?.textContent).toBe("4 unread · 2 heads");
    expect(card.querySelector(".catchup-range")?.textContent).toBe("18:04 – 18:36");
    expect(card.querySelectorAll(".catchup-bullets li")).toHaveLength(2);
    expect(card.querySelector(".catchup-bullets code")?.textContent).toBe("51db02f0");
    expect(card.querySelector("li.decision strong")?.textContent).toBe("Waiting for your decision:");
    expect(card.querySelector(".catchup-latest")?.textContent).toBe("Latest · Claude: Ship now?");
    expect(card.querySelector(".catchup-by")?.textContent).toBe("Summary by gpt-test · may leave out details");
    expect(card.querySelectorAll(".catchup-faces img")).toHaveLength(3);

    // A later update keeps the same row elements in place.
    window.ccb.setState(state(view(), { working: false }));
    expect(rows()).toEqual(before);
    expect(order()).toEqual(["a", "HEAD", "b", "c", "d", "e"]);
  });

  it("opens all originals in a centered viewer while keeping the main rows folded", () => {
    window.ccb.setState(state(view()));
    const originals=rows();
    const toggle = document.querySelector<HTMLButtonElement>('[data-action="toggle"]')!;
    // "Show N messages" opens the originals over the card; there is no button that dissolves the card.
    expect(toggle.textContent).toBe("Show 4 messages↗");
    expect(toggle.getAttribute("aria-haspopup")).toBe("dialog");
    expect(document.querySelector('[data-action="expand"]')).toBeNull();
    toggle.focus();toggle.click();
    expect(document.querySelectorAll("#messages .decoration-folded")).toHaveLength(4);
    expect(order()).toEqual(["a", "HEAD", "b", "c", "d", "e"]);
    expect(document.querySelectorAll(".summary-source-viewer .source-message")).toHaveLength(4);
    expect(rows()).toEqual(originals);
    document.querySelector<HTMLButtonElement>('[data-source-close]')!.click();
    expect(document.querySelector(".summary-source-viewer")).toBeNull();
    expect(document.querySelectorAll("#messages .decoration-folded")).toHaveLength(4);
    expect(document.activeElement?.getAttribute("data-action")).toBe("toggle");
  });

  it("shows loading with the selected model, and a failure with Retry", () => {
    window.ccb.setState(state(view({ key: "k2", state: "loading", bullets: [] })));
    expect(document.querySelector(".catchup-writing")?.textContent).toBe("Writing summary with gpt-test…");
    expect(document.querySelector(".catchup-by")).toBeNull();
    window.ccb.setState(state(view({ key: "k2", state: "failed", bullets: [], error: "The model timed out after 60 s." })));
    expect(document.querySelector(".catchup-error-title")?.textContent).toBe("Couldn’t write a summary");
    expect(document.querySelector(".catchup-error-detail")?.textContent).toBe("The model timed out after 60 s. Nothing was lost — all 4 messages are below.");
    document.querySelector<HTMLButtonElement>('[data-action="retry"]')!.click();
    expect(sent.at(-1)).toMatchObject(retried());
  });

  it("removes the group and unfolds when there is none", () => {
    window.ccb.setState(state(view()));
    window.ccb.setState(state(null));
    expect(document.querySelector(".catchup-head")).toBeNull();
    expect(document.querySelectorAll(".decoration-folded")).toHaveLength(0);
    expect(order()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("escapes bullets and only marks hex ids that look like ids", () => {
    expect(bulletHTML("<b>x</b> `code` deadbeef 1234567 abc1234")).toBe(
      "<li><span class=\"dot\" aria-hidden=\"true\"></span><span>&lt;b&gt;x&lt;/b&gt; <code>code</code> deadbeef 1234567 <code>abc1234</code></span></li>");
  });
});

it("preserves all mixed source targets beyond model limits in loading/ready/failed cards and opens them", async () => {
  const { sourceLinks } = await import("../src/links");
  const source = line("b");
  source.text = `${"long prose ".repeat(1500)}
[Report](<file:///tmp/final report.html>) [Alternate report](<file:///tmp/final report.html>)
[Site](https://example.org/a_(b)?x=1&y=2) <https://example.org/auto>
![Image](file:///tmp/picture.png) ![Video](file:///tmp/movie.mp4)
[Reference][ref] Bare: https://example.org/plain.
\`file:///tmp/code.pdf\`

[ref]: https://example.org/reference "Reference title"

[Unsafe](javascript:alert%281%29)
`;
  source.attachments = [{ name: "Attached", url: "file:///tmp/attached.zip", kind: "file" }];
  source.artifacts = [{ title: "Artifact", url: "https://claude.ai/public/artifacts/abc", host: "claude.ai" }];
  const expected = ["file:///tmp/final%20report.html", "https://example.org/a_(b)?x=1&y=2", "https://example.org/auto", "file:///tmp/picture.png", "file:///tmp/movie.mp4", "https://example.org/reference", "https://example.org/plain", "file:///tmp/code.pdf", "javascript:alert%281%29", "file:///tmp/attached.zip", "https://claude.ai/public/artifacts/abc"];
  expect(sourceLinks([source]).map((link) => link.url)).toEqual(expected);
  expect(sourceLinks([source])[0].labels).toEqual(["Report", "Alternate report"]);
  for (const phase of ["loading", "ready", "failed"] as const) {
    window.ccb.setState(state(view({ state: phase, bullets: ["Model omitted every reference"] }), { messages: [line("a"), source, line("c"), line("d"), line("e")] }));
    const links = [...document.querySelectorAll<HTMLAnchorElement>(".catchup-links a")];
    expect(links.map((link) => link.dataset.url)).toEqual(expected.filter((url) => !url.startsWith("javascript:")));
    expect(links[0].textContent).toBe("Report · Alternate report");
    expect(document.querySelector(".catchup-links")?.textContent).toContain("Unsafe");
    expect(document.querySelector(".catchup-links script")).toBeNull();
  }
  document.querySelector<HTMLAnchorElement>('.catchup-links [data-url="file:///tmp/final%20report.html"]')!.click();
  expect(sent.at(-1)).toEqual({ type: "openURL", url: "file:///tmp/final%20report.html", label: "Report · Alternate report" });
});

// A component in a folded row is never laid out, so the chat never builds its frame: the viewer draws it live itself.
it("shows the components of folded messages as real, live, read-only components in the viewer (no raw data)", () => {
  const info = { template: "<p id=card>chart</p>", version: 1, working: false, updated: false, hasPrevious: false };
  const shown = { name: "inline-chart", data: '{"title":"Weekly installs"}', command: "touch /tmp/never-run", folder: "/tmp", detail: "touch /tmp/never-detail", card: "c1", every: 1 };
  const withCard = (m: MessageView) => m.id === "c" ? { ...m, displays: [shown], previews: [{ name: "inline-chart", data: '{"title":"Preview"}' }] } : m;
  const base = state(view());
  window.ccb.setState({ ...base, components: { "inline-chart": info }, messages: base.messages.map(withCard) });
  const folded = document.querySelector<HTMLElement>('#messages [data-id="c"]')!;
  expect(folded.classList.contains("decoration-folded")).toBe(true);
  const before = sent.length;
  document.querySelector<HTMLButtonElement>('[data-action="toggle"]')!.click();
  const dialog = document.querySelector<HTMLElement>(".summary-source-viewer")!;
  const frames = [...dialog.querySelectorAll<HTMLIFrameElement>('[data-source-id="c"] .source-live iframe.component-frame')];
  expect(frames).toHaveLength(2);
  // Built at once (not lazy), from the stored data, in the viewer's own frames.
  expect(frames.map((frame) => frame.srcdoc.includes("Weekly installs") || frame.srcdoc.includes("Preview"))).toEqual([true, true]);
  expect(frames[0].classList.contains("pending")).toBe(false);
  expect(frames[0].getAttribute("sandbox")).toBe("allow-scripts");
  // Never the raw-data fallback, never a snapshot of the folded chat frame, never a command or a call to the app.
  expect(dialog.querySelector(".source-card pre")).toBeNull();
  expect(dialog.querySelector(".source-static-frame")).toBeNull();
  expect(JSON.stringify(sent.slice(before))).not.toMatch(/never-run|never-detail/);
  document.querySelector<HTMLButtonElement>('[data-source-close]')!.click();
  window.ccb.setState(state(null));
});

it("a component that shows nothing (status empty) is left out of the viewer like in the chat", () => {
  const info = { template: "<p>x</p>", version: 1, working: false, updated: false, hasPrevious: false };
  const base = state(view());
  window.ccb.setState({ ...base, components: { "inline-chart": info },
    messages: base.messages.map((m) => m.id === "c" ? { ...m, displays: [{ name: "inline-chart", data: "", status: "empty" as const }] } : m) });
  document.querySelector<HTMLButtonElement>('[data-action="toggle"]')!.click();
  expect(document.querySelector('.summary-source-viewer [data-source-id="c"] .source-card')).toBeNull();
  document.querySelector<HTMLButtonElement>('[data-source-close]')!.click();
  window.ccb.setState(state(null));
});

it("a component the page cannot draw (it throws, or has none) leaves the dialog without a live card and still opens", () => {
  const info = { template: "<p>x</p>", version: 1, working: false, updated: false, hasPrevious: false };
  const base = state(view());
  window.ccb.setState({ ...base, components: { "inline-chart": info },
    messages: base.messages.map((m) => m.id === "c" ? { ...m, displays: [{ name: "inline-chart", data: '{"title":"T"}' }] } : m) });
  for (const draw of [() => { throw new Error("no page"); }, () => null]) {
    const spy = vi.spyOn(page, "component").mockImplementation(draw);
    try {
      document.querySelector<HTMLButtonElement>('[data-action="toggle"]')!.click();
      const dialog = document.querySelector<HTMLElement>(".summary-source-viewer")!;
      expect(dialog.querySelector('[data-source-id="c"]')).not.toBeNull();
      expect(dialog.querySelector(".source-live")).toBeNull();
      expect(spy).toHaveBeenCalled();
      document.querySelector<HTMLButtonElement>('[data-source-close]')!.click();
    } finally { spy.mockRestore(); }
  }
  window.ccb.setState(state(null));
});

it("puts exact interval triggers only on each last bot footer, never beside Send", () => {
  window.ccb.setState(state(null, { messages: [line("u1", "user"), line("b1"), line("n", "notice"), line("b2"), line("u2", "user"), line("b3")] }));
  expect(document.querySelector(".composer-tools .catchup-button, .composer-tools .interval-summary-trigger")).toBeNull();
  const buttons = [...document.querySelectorAll<HTMLButtonElement>(".interval-summary-trigger")];
  expect(buttons.map(b => b.closest<HTMLElement>(".row")?.dataset.id)).toEqual(["b2", "b3"]);
  // App notices count as replies (contract/summary.ts `isSummaryReply`), as the desktop always counted them.
  expect(buttons.map(b => b.textContent)).toEqual(["Summarize 3 replies", "Summarize 1 reply"]);
  buttons[0].click();
  expect(sent.at(-1)).toMatchObject({ type: "hostCall", plugin: "botling.catchup", method: "interval", params: { botId: "catchup-bot", userMessageId: "u1" } });
});


it("no \"Summarize N replies\" under an open question left out of its stretch's summary", () => {
  const question: MessageView = { ...line("q"), choices: [{ label: "A", detail: null, recommended: false }, { label: "B", detail: null, recommended: false }], open: true };
  const messages = [line("u1", "user"), line("b1"), line("b2"), question];
  window.ccb.setState(state(null, { messages, intervalSummaries: [view({ key: "iq", ids: ["b1", "b2"], count: 2, manual: true })] }));
  expect(document.querySelector('[data-id="q"]')?.classList.contains("decoration-folded")).toBe(false);
  expect(document.querySelector(".interval-summary-trigger")).toBeNull();
  // Without that summary the stretch can be summarized again.
  window.ccb.setState(state(null, { messages, intervalSummaries: [] }));
  expect(document.querySelector('[data-id="q"] .interval-summary-trigger')?.textContent).toBe("Summarize 3 replies");
});

it("deduplicates only equal targets and preserves literal punctuation and escaped captions", async () => {
  const { sourceLinks } = await import("../src/links");
  const source = line("literal");
  source.text = '[A & B](https://example.org/a?q=1#one) [Other](https://example.org/a?q=1#two) [Again](https://example.org/a?q=1#one) `file:///tmp/report.`';
  expect(sourceLinks([source])).toEqual([
    { url: "https://example.org/a?q=1#one", labels: ["A & B", "Again"] },
    { url: "https://example.org/a?q=1#two", labels: ["Other"] },
    { url: "file:///tmp/report.", labels: [] },
  ]);
});

it("leaves user boundaries and open replies visible and takes links only from the closed interval", () => {
  const before = line("a", "user");
  before.text = "[boundary](https://example.org/boundary)";
  const inside = line("b");
  inside.text = `${"long ".repeat(3000)} [inside](file:///tmp/inside.html)`;
  inside.artifacts = [{ title: "Result", url: "https://claude.ai/public/artifacts/interval", host: "claude.ai" }];
  const closing = line("c", "user");
  const open = line("d");
  open.text = "[outside](https://example.org/outside)";
  window.ccb.setState(state(view({ ids: ["b"], count: 1, manual: true }), { messages: [before, inside, closing, open] }));
  expect(document.querySelector('[data-id="a"]')?.classList.contains("decoration-folded")).toBe(false);
  expect(document.querySelector('[data-id="c"]')?.classList.contains("decoration-folded")).toBe(false);
  expect(document.querySelector('[data-id="d"]')?.classList.contains("decoration-folded")).toBe(false);
  expect([...document.querySelectorAll<HTMLElement>(".catchup-links [data-url]")].map(e => e.dataset.url)).toEqual([
    "file:///tmp/inside.html", "https://claude.ai/public/artifacts/interval"
  ]);
  window.ccb.setState(state(null, { messages: [inside] }));
  expect(document.querySelector(".interval-summary-trigger")).toBeNull();
});

it("keeps historical cards, links, retry targets and expansion independent in every phase", () => {
  const old = line("old");
  old.text = `${"context ".repeat(4000)} [Report](file:///tmp/exact.html) [Same](file:///tmp/exact.html)`;
  old.artifacts = [{ title: "Artifact", url: "https://claude.ai/public/artifacts/old", host: "claude.ai" }];
  const messages = [line("u1", "user"), old, line("metadata", "notice"), line("u2", "user"), line("new"), line("u3", "user")];
  const older = view({ key: "older", ids: ["old", "metadata"], count: 1, manual: true, speakerCounts: { codex: 1 } });
  const newer = view({ key: "newer", ids: ["new"], count: 1, manual: true, automatic: true, speakerCounts: { unknown: 1 } });
  const draw = (phase: CatchUpView["state"], extra: Partial<ChatState> = {}) => window.ccb.setState(state(null, {
    messages, intervalSummaries: [{ ...older, state: phase }, newer], lang: "zh-Hant", ...extra,
  }));
  draw("loading");
  const heads = () => [...document.querySelectorAll<HTMLElement>(".interval-summary-head")];
  const sourceURLs = () => [...heads()[0].querySelectorAll<HTMLElement>(".catchup-links [data-url]")].map(a => a.dataset.url);
  expect(heads()).toHaveLength(2);
  expect(sourceURLs()).toEqual(["file:///tmp/exact.html", "https://claude.ai/public/artifacts/old"]);
  expect(heads()[0].querySelector(".catchup-card")).not.toBeNull();
  expect(heads()[1].querySelector(".catchup-card")).not.toBeNull();
  expect(heads()[0].querySelector(".catchup-meta")?.textContent).toContain("1 則回覆");
  expect(heads()[1].querySelector(".catchup-meta")?.textContent).toContain("1 則回覆");
  expect(heads()[0].querySelector('[data-action="toggle"]')?.textContent).toContain("2");
  expect(heads()[1].querySelector(".interval-auto, .speaker")).toBeNull();
  heads()[0].querySelector<HTMLButtonElement>('[data-action="toggle"]')!.click();
  expect(document.querySelector('[data-id="old"]')?.classList.contains("decoration-folded")).toBe(true);
  expect(document.querySelector('[data-id="metadata"]')?.classList.contains("decoration-folded")).toBe(true);
  expect(document.querySelector('[data-id="new"]')?.classList.contains("decoration-folded")).toBe(true);
  draw("failed");
  expect(sourceURLs()).toHaveLength(2);
  expect(heads()[0].querySelector('[data-action="toggle"]')?.getAttribute("aria-expanded")).toBe("true");
  heads()[0].querySelector<HTMLButtonElement>('[data-action="retry"]')!.click();
  expect(sent.at(-1)).toMatchObject(retried("older"));
  draw("ready");
  expect(sourceURLs()).toHaveLength(2);
  expect(messages.filter(m => m.role === "user").every(m => !document.querySelector(`[data-id="${m.id}"]`)?.classList.contains("decoration-folded"))).toBe(true);
  // Re-render, change language, and switch chat: expansion belongs to the exact chat/range.
  draw("ready", { lang: "en" });
  expect(heads()[0].querySelector('[data-action="toggle"]')?.getAttribute("aria-expanded")).toBe("true");
  draw("ready", { botID: "different-chat" });
  expect(heads()[0].querySelector('[data-action="toggle"]')?.getAttribute("aria-expanded")).toBe("false");
  window.ccb.setState(state(null, { messages: [], subagent: { id: "sub" } as ChatState["subagent"] }));
  expect(heads()).toHaveLength(0);
  expect(document.querySelector(".interval-summary-trigger")).toBeNull();
});

it("folds timestamped component requests and attachments within the cutoff", () => {
  const style = document.createElement("style");
  style.textContent = chatCSS + catchupCSS;
  document.head.append(style);
  const request = (id: string, stamp: string): MessageView => ({ ...line(id, "relay"), stamp,
    reactionEnabled: true, attachments: [{ name: `${id}.png`, kind: "image", url: `file:///tmp/${id}.png` }] });
  const messages = [line("boundary", "user"), line("reply"), request("contribution", "Today 9:11 pm"),
    request("token", "Today 10:17 pm"), line("last"), line("next", "user"), request("later", "Later")];
  const ids = ["reply", "contribution", "token", "last"];
  const container = (id: string) => {
    const row = document.querySelector<HTMLElement>(`[data-id="${id}"]`)!;
    return row.closest<HTMLElement>(".stamped") ?? row;
  };
  try {
    for (const interval of [false, true]) {
      const summary = view({ key: `stamped-${interval}`, ids, count: 2, manual: interval });
      for (const phase of ["loading", "ready", "failed"] as const) {
        summary.state = phase;
        window.ccb.setState(state(interval ? null : summary, { messages, intervalSummaries: interval ? [summary] : [] }));
        for (const id of ids) expect(getComputedStyle(container(id)).display, `${phase}: ${id}`).toBe("none");
        for (const id of ["boundary", "next", "later"]) expect(getComputedStyle(container(id)).display).not.toBe("none");
        const original = container("contribution"), image = original.querySelector("img.thumb");
        expect(document.querySelectorAll(".catchup-links [data-url]")).toHaveLength(2);
        document.querySelector<HTMLButtonElement>('[data-action="toggle"]')!.click();
        expect(container("contribution")).toBe(original);
        expect(original.querySelector("img.thumb")).toBe(image);
        expect(image).not.toBeNull();
        for (const id of ids) expect(getComputedStyle(container(id)).display).toBe("none");
        expect(document.querySelectorAll(".source-message")).toHaveLength(ids.length);
        document.querySelector<HTMLButtonElement>('[data-source-close]')!.click();
        expect(getComputedStyle(original).display).toBe("none");
      }
    }
    window.ccb.setState(state(null, { messages, intervalSummaries: [] }));
    for (const id of ids) expect(getComputedStyle(container(id)).display).not.toBe("none");
  } finally { style.remove(); }
}, 30000);


it.each([false, true])("uses the existing Catch-up shell for interval summaries (automatic=%s)", automatic => {
  const summary = view({ manual: true, automatic, ids: ["b", "c", "metadata"], count: 2, heads: null, speakerCounts: { codex: 2 } });
  window.ccb.setState(state(null, { messages: [line("a", "user"), line("b"), line("metadata", "notice"), line("c")], intervalSummaries: [summary], lang: "en" }));
  const head = document.querySelector(".interval-summary-head")!;
  expect(head.querySelector(".catchup-card.stacked .catchup-card-body")).not.toBeNull();
  expect(head.querySelector(".row.bot, .bot-bubble, .speaker, .interval-auto, .interval-originals")).toBeNull();
  expect(head.querySelector(".catchup-title")?.textContent).toBe("Catch-up");
  expect(head.querySelector(".catchup-meta")?.textContent).toBe("2 replies · 1 head");
  expect(head.querySelector(".catchup-range")?.textContent).toBe("18:04 – 18:36");
  expect(head.textContent).not.toContain("unread");
  expect(head.querySelector(".catchup-foot .catchup-latest")?.textContent).toBe("Latest · Claude: Ship now?");
  expect(head.querySelectorAll(".catchup-faces img")).toHaveLength(2);
  expect(head.querySelector('[data-action="toggle"]')?.textContent).toContain("Show 3 messages");
  expect(head.querySelector(".catchup-by")?.textContent).toContain("gpt-test");
});


it("derives interval header/footer from real source metadata absent in the interval payload", () => {
  const summary = view({manual:true,automatic:true,ids:["b","c"],count:2,heads:null,speakerCounts:{codex:2},since:null,until:null,latest:null});
  window.ccb.setState(state(null,{messages:[line("a","user"),{...line("b"),sourceTime:"10:21 PM"},{...line("c"),sourceTime:"10:31 PM",sourceAuthor:"Garden",sourceEngine:"codex",text:"Latest real reply"}],intervalSummaries:[summary],lang:"en"}));
  expect(document.querySelector(".catchup-range")?.textContent).toBe("10:21 PM – 10:31 PM");
  expect(document.querySelector(".catchup-latest")?.textContent).toBe("Latest · Garden · Codex: Latest real reply");
  expect(document.querySelector(".catchup-meta")?.textContent).toBe("2 replies · 1 head");
});

describe("card shelf in the summary card", () => {
  it("shows the covered messages' cards under the bullets, kept across an update, and none when no covered message holds a card", () => {
    const withCard = (id: string): MessageView => ({ ...line(id), displays: [{ name: "usage", data: "{\"pct\":91}" }] });
    const make = (cards: boolean) => state(view({ postedAt: { c: Date.now() } }), { messages: ["a", "b", "c", "d", "e"].map((id) => (cards && id === "c" ? withCard(id) : line(id, id === "a" ? "user" : "bot"))) });
    window.ccb.setState(make(true));
    const body = document.querySelector(".catchup-card-body")!;
    expect([...body.children].map((el) => el.className.split(" ")[0])).toContain("catchup-shelf");
    expect(body.querySelector(".catchup-bullets")!.compareDocumentPosition(body.querySelector(".catchup-shelf")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(body.querySelectorAll(".shelf-tile")).toHaveLength(1);
    const tile = body.querySelector(".shelf-tile");
    window.ccb.setState(make(true));
    expect(document.querySelector(".shelf-tile")).toBe(tile);
    window.ccb.setState(make(false));
    expect(document.querySelectorAll(".shelf-tile")).toHaveLength(0);
    expect(document.querySelector<HTMLElement>(".catchup-shelf")?.hidden).toBe(true);
  });

  it("lets the shelf go (its drawn tiles and size watchers) when the summary card goes away", () => {
    const clear = vi.spyOn(CatchUpShelf.prototype, "clear");
    try {
      const withCard: MessageView = { ...line("c", "bot"), displays: [{ name: "usage", data: "{\"pct\":91}" }] };
      window.ccb.setState(state(view(), { messages: [line("a", "user"), line("b"), withCard, line("d"), line("e")] }));
      expect(document.querySelectorAll(".shelf-tile")).toHaveLength(1);
      clear.mockClear();
      window.ccb.setState(state(null));
      expect(clear).toHaveBeenCalled();
    } finally { clear.mockRestore(); }
  });
});
