// @vitest-environment jsdom
// Botling 3's compact unread summary: a ready summary is one line until the user opens it; opened, it is the full card
// as before; one still writing or failed shows in full (its Retry lives in the body).
import { beforeAll, describe, expect, it } from "vitest";
import type { ChatState } from "../../../../Web/src/types";
import { catchupCSS, line, openPage, withSummaries } from "./page";
import type { CatchUpView } from "../src/types";

const view = (extra: Partial<CatchUpView> = {}): CatchUpView => ({
  key: "k1", ids: ["b", "c", "d", "e"], count: 4, heads: 2, state: "ready",
  bullets: ["Build passed for 51db02f0"], model: "gpt-test", since: "18:04", until: "18:36", latest: "Claude: Ship now?", ...extra,
});
const state = (catchUp: CatchUpView): ChatState => withSummaries({
  botID: "compact-bot", botName: "Garden", messages: ["a", "b", "c", "d", "e"].map((id) => line(id, id === "a" ? "user" : "bot")),
  working: false, avatar: "face", placeholder: "", replyingTo: null, pendingFiles: [], components: {}, catchUp,
});
const card = () => document.querySelector<HTMLElement>(".catchup-card")!;
const unfold = () => document.querySelector<HTMLButtonElement>('[data-action="unfold"]')!;

beforeAll(openPage);

describe("compact unread summary", () => {
  it("is one line by default: what it is, its newest line, Show N messages and a chevron; the full content stays in the card", () => {
    window.ccb.setState(state(view()));
    expect(card().classList.contains("collapsed")).toBe(true);
    expect(card().classList.contains("expanded")).toBe(false);
    const one = card().querySelector(".catchup-line")!;
    expect(one.querySelector(".catchup-line-title")?.textContent).toBe("4 unread · since 18:04");
    expect(one.querySelector(".catchup-line-latest")?.textContent).toBe("Claude: Ship now?");
    expect(one.querySelector('[data-action="toggle"]')?.textContent).toBe("Show 4 messages↗");
    expect(unfold().getAttribute("aria-expanded")).toBe("false");
    // Nothing is removed: the bullets, sources and footer are still in the card (CSS folds them).
    expect(card().querySelectorAll(".catchup-bullets li")).toHaveLength(1);
    expect(card().querySelector(".catchup-by")).not.toBeNull();
  });

  it("opens to the full card on the chevron and folds again, and a later update keeps it open", () => {
    window.ccb.setState(state(view({ key: "k2" })));
    expect(card().classList.contains("collapsed")).toBe(true);
    unfold().click();
    expect(card().classList.contains("expanded")).toBe(true);
    expect(card().classList.contains("collapsed")).toBe(false);
    expect(unfold().getAttribute("aria-expanded")).toBe("true");
    window.ccb.setState(state(view({ key: "k2", latest: "Claude: Ship later?" })));
    expect(card().classList.contains("expanded")).toBe(true);
    unfold().click();
    expect(card().classList.contains("collapsed")).toBe(true);
  });

  it("opening one summary does not open another (the choice is kept by summary)", () => {
    window.ccb.setState(state(view({ key: "k4" })));
    unfold().click();
    expect(card().classList.contains("expanded")).toBe(true);
    window.ccb.setState(state(view({ key: "k5" })));
    expect(card().classList.contains("collapsed")).toBe(true);
  });

  it.each(["loading", "failed"] as const)("shows a %s summary in full, with no one-line form", (kind) => {
    window.ccb.setState(state(view({ key: `k-${kind}`, state: kind, bullets: [], error: kind === "failed" ? "boom" : undefined })));
    expect(card().classList.contains("expanded")).toBe(true);
    expect(card().querySelector(".catchup-line")).toBeNull();
    if (kind === "failed") expect(card().querySelector('[data-action="retry"]')).not.toBeNull();
  });

  it("styles the folded card as one line (no body, no stack behind it)", () => {
    expect(catchupCSS).toContain(".catchup-card.collapsed > .catchup-card-body { display: none; }");
    expect(catchupCSS).toContain(".catchup-card.collapsed.stacked::before, .catchup-card.collapsed.stacked::after { display: none; }");
    expect(catchupCSS).toContain(".catchup-head:has(.catchup-card.collapsed) .catchup-divider { display: none; }");
  });
});
