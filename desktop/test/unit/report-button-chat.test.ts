// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sent } from "../../../Web/src/bridge";
import { messageElement } from "../../../Web/src/messages";
import type { MessageView } from "../../../Web/src/types";

// A reply that links a .md or .html report (in an artifacts folder): the chat shows a button the user may press
// (2026-11-21: "a .md needs no preview; a .md or .html report gets a button I can choose to press"). Nothing is
// previewed, framed or opened until the button is pressed.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

function message(overrides: Partial<MessageView>): MessageView {
  return {
    id: "m1", role: "bot", text: "", stamp: null, avatar: null,
    choices: null, chosen: null, answer: null, open: false, display: null,
    attachments: null, replyTo: null, replyPreview: null, openable: false,
    ...overrides,
  };
}
const card = (extra: Record<string, unknown> = {}) => JSON.stringify({
  path: "/p/.bot/artifacts/report.md", url: "file:///p/.bot/artifacts/report.md", name: "report.md", title: "競品報告", missing: false, report: "md", ...extra,
});
// The page card's component, as the app would hand it to the chat: it must not be used for a button.
const components = { "網頁預覽卡片": { template: "<p>frame</p>", about: "", builtIn: true } } as never;

beforeEach(() => {
  sent.length = 0;
  document.body.innerHTML = "";
});

describe("report buttons", () => {
  it("draw a linked .md report as a button with its title, and no frame or preview", () => {
    const row = messageElement(message({ text: "[競品報告](file:///p/.bot/artifacts/report.md)", previews: [{ name: "網頁預覽卡片", data: card() }] }), components);
    const buttons = row.querySelectorAll(".report-card");
    expect(buttons.length).toBe(1);
    expect(buttons[0]!.querySelector(".report-title")?.textContent).toBe("競品報告");
    expect(buttons[0]!.querySelector(".report-kind")?.textContent).toBe("report.md");
    expect(row.querySelector("iframe")).toBeNull();
    expect(row.querySelector(".page-preview, .plugin-component, .component-frame")).toBeNull();
  });

  it("do nothing until pressed; pressing asks the app to open the report in its own view", () => {
    const row = messageElement(message({ text: "x", previews: [{ name: "網頁預覽卡片", data: card() }] }), components);
    expect(sent).toEqual([]);
    const open = row.querySelector<HTMLButtonElement>(".report-open")!;
    expect(open.tagName).toBe("BUTTON");
    expect(open.dataset.url).toBe("file:///p/.bot/artifacts/report.md");
    open.click();
    expect(sent).toEqual([{ type: "openReport", url: "file:///p/.bot/artifacts/report.md", label: "競品報告" }]);
  });

  it("put a folder button just left of Open, named after the report, that asks to show the file and only that", () => {
    for (const [platform, tip, label] of [["MacIntel", "Show in Finder", "Show report 競品報告 in Finder"], ["Linux x86_64", "Show in folder", "Show report 競品報告 in folder"]]) {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform!);
      sent.length = 0;
      const row = messageElement(message({ text: "x", previews: [{ name: "網頁預覽卡片", data: card() }] }), components);
      const reveal = row.querySelector<HTMLButtonElement>(".report-open")!.previousElementSibling as HTMLButtonElement;
      expect([reveal.className, reveal.tagName, reveal.type, reveal.textContent]).toEqual(["report-reveal", "BUTTON", "button", ""]);
      expect([reveal.title, reveal.getAttribute("aria-label"), reveal.dataset.url]).toEqual([tip, label, "file:///p/.bot/artifacts/report.md"]);
      // Its wrapper keeps out of the report box's own `.report-actions` styles.
      expect(reveal.parentElement!.className).toBe("report-card-actions");
      reveal.click();
      expect(sent).toEqual([{ type: "revealFile", url: "file:///p/.bot/artifacts/report.md" }]);
    }
    vi.restoreAllMocks();
  });

  it("draw an .html report the same way (a button, not a live preview)", () => {
    const html = card({ path: "/p/.bot/artifacts/r.html", url: "file:///p/.bot/artifacts/r.html", name: "r.html", report: "html", title: "報告頁" });
    const row = messageElement(message({ text: "x", previews: [{ name: "網頁預覽卡片", data: html }] }), components);
    expect(row.querySelectorAll(".report-card").length).toBe(1);
    expect(row.querySelector("iframe")).toBeNull();
    row.querySelector<HTMLButtonElement>(".report-open")!.click();
    expect(sent).toEqual([{ type: "openReport", url: "file:///p/.bot/artifacts/r.html", label: "報告頁" }]);
  });

  it("draw no button for a file that is not there", () => {
    const row = messageElement(message({ text: "x", previews: [{ name: "網頁預覽卡片", data: card({ missing: true }) }] }), components);
    expect(row.querySelector(".report-card")).toBeNull();
    expect(row.querySelector("iframe")).toBeNull();
  });

  it("draw nothing for a reply with no report", () => {
    const row = messageElement(message({ text: "[docs](https://example.com)" }), components);
    expect(row.querySelector(".report-card")).toBeNull();
  });
});

describe("what a report button needs", () => {
  it("a report entry with no URL to open draws neither a button nor the component", () => {
    for (const data of [card({ url: undefined }), card({ url: "" })]) {
      const row = messageElement(message({ id: "nourl", text: "x", previews: [{ name: "網頁預覽卡片", data }] }), components);
      expect(row.querySelector(".report-card"), data).toBeNull();
      expect(row.querySelector(".component-frame, .page-preview"), data).toBeNull();
    }
  });

  it("a blank title gives way to the file name, shown once", () => {
    const row = messageElement(message({ id: "blank", text: "x", previews: [{ name: "網頁預覽卡片", data: card({ title: "   " }) }] }), components);
    expect(row.querySelector(".report-title")?.textContent).toBe("report.md");
    expect(row.querySelector(".report-kind")).toBeNull();
    expect(row.querySelector(".report-open")?.getAttribute("aria-label")).toBe("Open report report.md");
  });

  it("an entry that carries a src is a live preview even with a report kind (it is never turned into a button)", () => {
    const data = card({ path: "/p/.bot/artifacts/a.html", url: "file:///p/.bot/artifacts/a.html", name: "a.html", report: "html", src: "botling-card://preview/p/a.html" });
    const row = messageElement(message({ id: "src", text: "x", previews: [{ name: "網頁預覽卡片", data }] }), components);
    expect(row.querySelector(".report-card")).toBeNull();
  });

  it("a report kind other than md or html is not a button", () => {
    const row = messageElement(message({ id: "pdf", text: "x", previews: [{ name: "網頁預覽卡片", data: card({ report: "pdf" }) }] }), components);
    expect(row.querySelector(".report-card")).toBeNull();
  });
});

describe("report buttons leave the live preview cards alone", () => {
  it("an entry with a src (a <show> card's data, older data) or no report kind still draws the component", () => {
    for (const data of [JSON.stringify({ path: "/p/.bot/artifacts/a.html", url: "file:///p/.bot/artifacts/a.html", name: "a.html", src: "botling-card://preview/p/a.html" }), "{}", JSON.stringify({ url: "report.html" })]) {
      const row = messageElement(message({ id: "legacy", text: "x", previews: [{ name: "網頁預覽卡片", data }] }), components);
      expect(row.querySelector(".report-card"), data).toBeNull();
    }
  });
});
