// @vitest-environment jsdom
// The 精美 / 簡報圖 toggles attached to the composer's visual-replies switch: when they show, and what a press writes.
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "../../../Web/src/i18n";
import { setComposerHost, type ComposerHost, type ModelChange, type ModelPreferences } from "../../../Web/src/composer-host";
import { Composer } from "../../../Web/src/composer";
import { readChatCss } from "../../../Web/test/helpers/chat-css";
import type { ChatState } from "../../../Web/src/types";
import { fake } from "../helpers/typed-fakes";
import { drainMicrotasks } from "../helpers/wait-c";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const writes: ModelChange[] = [];
const host = (configure?: ComposerHost["configureModels"]) => setComposerHost(fake<ComposerHost>({
  configureModels: configure ?? (async (botId: string, change: ModelChange) => { writes.push(change); return fake<ModelPreferences>({ botId, ...(change.slidesMode ? { slidesMode: true } : {}), ...(change.polishedMode ? { polishedMode: true } : {}) }); }),
}));
const state = (more: Partial<ChatState> = {}) => fake<ChatState>({ botID: "B", botName: "B", placeholder: "", pendingFiles: [], replyingTo: null, graphicMode: true, ...more });
const extras = () => [...document.querySelectorAll<HTMLButtonElement>(".graphic-extra")];
const flush = () => drainMicrotasks();

beforeEach(() => { writes.length = 0; document.body.innerHTML = ""; setLanguage("en"); host(); });
afterEach(() => setComposerHost(null));

describe("the refinement toggles", () => {
  it("show only while visual replies are on and usable, keeping their saved values", () => {
    const composer = new Composer(document.body);
    composer.update(state({ graphicMode: false, polishedMode: true }));
    expect(extras().map(button => button.hidden)).toEqual([true, true]);
    composer.update(state({ polishedMode: true }));
    expect(extras().map(button => [button.hidden, button.getAttribute("aria-pressed")])).toEqual([[false, "true"], [false, "false"]]);
    composer.update(state({ graphicModeBlocked: "unsupported" }));
    expect(extras().map(button => button.hidden)).toEqual([true, true]);
    composer.update(state({ graphicMode: undefined }));
    expect(extras().map(button => button.hidden)).toEqual([true, true]);
    composer.update(state({ subagent: fake<NonNullable<ChatState["subagent"]>>({}) }));
    expect(extras().map(button => button.hidden)).toEqual([true, true]);
  });

  it("are icons beside the switch in one group, named in both languages", () => {
    for (const [language, names] of [["zh-Hant", ["精美：重要的圖交給 Opus 仔細畫，較慢、較花額度", "簡報圖：少字、灰色主體加一個重點色，適合投影片"]],
      ["en", ["Polished: Opus draws the pictures worth keeping; slower and uses more quota", "Slides: few words, gray with one accent color, made for a deck"]]] as const) {
      document.body.innerHTML = "";
      setLanguage(language);
      new Composer(document.body).update(state());
      const group = document.querySelector(".graphic-group")!;
      expect(group.parentElement!.className).toBe("composer-tools");
      expect(group.firstElementChild!.querySelector(".graphic-switch")).not.toBeNull();
      expect(extras().map(button => button.title)).toEqual(names);
      expect(extras().map(button => button.getAttribute("aria-label"))).toEqual(names);
      for (const button of extras()) { expect(button.textContent).toBe(""); expect(button.querySelector("svg")).not.toBeNull(); }
    }
  });

  it("a hidden one takes no room", () => {
    const style = document.createElement("style");
    style.textContent = readChatCss();
    document.head.append(style);
    try {
      new Composer(document.body).update(state({ graphicMode: false }));
      for (const button of extras()) expect(getComputedStyle(button).display).toBe("none");
    } finally { style.remove(); }
  });

  it("each press writes its own field, on then off", async () => {
    new Composer(document.body).update(state());
    const [polished, slides] = extras();
    polished!.click();
    await flush();
    slides!.click();
    await flush();
    expect([polished!.getAttribute("aria-pressed"), slides!.getAttribute("aria-pressed")]).toEqual(["true", "true"]);
    polished!.click();
    await flush();
    expect(writes).toEqual([{ polishedMode: true }, { slidesMode: true }, { polishedMode: false }]);
    expect(polished!.getAttribute("aria-pressed")).toBe("false");
  });

  it("a failed save says so and stays as it was", async () => {
    host(async () => { throw new Error("disk full"); });
    new Composer(document.body).update(state());
    extras()[0]!.click();
    await flush();
    expect(extras()[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(document.body.textContent).toContain("disk full");
  });
});
