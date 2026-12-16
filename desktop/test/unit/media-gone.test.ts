// @vitest-environment jsdom
// A line's picture or video whose file was deleted shows 「檔案已刪除」 instead of a dead player (Web/src/media-gone.ts;
// user decision 2026-12-15: no copy is kept). The chat page cannot read a response (`connect-src 'none'`), so after one
// fails it loads the host's probe URL as a picture: loaded means deleted. jsdom loads no picture, so `Image` is stubbed.
import { afterEach, beforeEach, expect, it } from "vitest";
import { attachmentURL, goneProbeURL, isGoneProbe, localMediaSource } from "../../src/contract/attachment-url";
import { setLanguage } from "../../../Web/src/i18n";
import { setMediaSource } from "../../../Web/src/markdown";
import { installDeletedMedia, setGoneProbe } from "../../../Web/src/media-gone";
import { attachmentStrip } from "../../../Web/src/message-body";

const RealImage = globalThis.Image;
let deleted = new Set<string>();
const probed: string[] = [];

/** A picture that "loads" only for a probe of a deleted file. */
class ProbeImage extends EventTarget {
  set src(url: string) {
    probed.push(url);
    const plain = url.replace(/[?&]gone-probe=1$/, "");
    queueMicrotask(() => this.dispatchEvent(new Event(deleted.has(plain) ? "load" : "error")));
  }
}

// CS-08: fixed delay kept — one macrotask turn drains the fake probe's queueMicrotask events (no race); the no-probe test asserts nothing happens.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const fail = (element: Element) => element.dispatchEvent(new Event("error"));

beforeEach(() => {
  (globalThis as { Image: unknown }).Image = ProbeImage;
  setGoneProbe(goneProbeURL);
  deleted = new Set();
  probed.length = 0;
});
afterEach(() => {
  (globalThis as { Image: unknown }).Image = RealImage;
  setGoneProbe(() => null);
  setMediaSource((url) => url);
  setLanguage("en");
  document.body.replaceChildren();
});

it("the probe URL is only for chat-origin attachments, and main reads it back", () => {
  const url = attachmentURL("bot-a", "file:///work/out/plot.png", "m1");
  const probe = goneProbeURL(url)!;
  expect(probe).toBe(`${url}&gone-probe=1`);
  expect(isGoneProbe(new URL(probe).searchParams)).toBe(true);
  expect(isGoneProbe(new URL(url).searchParams)).toBe(false);
  expect(goneProbeURL(attachmentURL("bot-a", "file:///work/out/plot.png"))).toMatch(/\?gone-probe=1$/);
  for (const other of ["file:///work/out/plot.png", "https://example.com/a.png", "botling-chat://chat/index.html", `${url}#x`]) expect(goneProbeURL(other), other).toBeNull();
});

it("a line's picture whose file was deleted becomes 「檔案已刪除」, with its name on hover", async () => {
  setLanguage("zh-Hant");
  installDeletedMedia(document);
  const src = attachmentURL("bot-a", "file:///work/out/plot.png", "m1");
  deleted.add(src);
  document.body.innerHTML = `<div class="bubble"><img class="media" src="${src}" alt="plot"><img class="media" src="${attachmentURL("bot-a", "file:///work/out/other.png", "m1")}" alt="other"></div>`;
  const [gone, there] = [...document.querySelectorAll("img")];
  fail(gone!);
  fail(there!);
  await settle();
  const label = document.querySelector(".file-chip.gone")!;
  expect(label.textContent).toBe("檔案已刪除");
  expect(label.getAttribute("title")).toBe("plot");
  expect(label.querySelector("svg")).not.toBeNull();
  // One that failed for another reason stays as it was.
  expect(document.querySelectorAll("img.media")).toHaveLength(1);
  expect(probed).toHaveLength(2);
});

it("an attachment's video: deleted → the label; otherwise → the missing chip, as before", async () => {
  setMediaSource((url, line) => localMediaSource("bot-a", url, line));
  const gone = { name: "clip.mp4", kind: "video" as const, url: "file:///work/out/clip.mp4" };
  const moved = { name: "old.mp4", kind: "video" as const, url: "file:///work/out/old.mp4" };
  document.body.append(attachmentStrip([gone, moved]));
  const [first, second] = [...document.querySelectorAll("video")];
  deleted.add(first!.getAttribute("src")!);
  fail(first!);
  fail(second!);
  await settle();
  expect(document.querySelector(".file-chip.gone")?.textContent).toBe("File deleted");
  expect(document.querySelector(".file-chip.missing")?.textContent).toBe("old.mp4 (moved or deleted)");
  expect(document.querySelectorAll("video")).toHaveLength(0);
});

it("with no probe (a page loaded from file://), nothing is asked and the old handling stays", async () => {
  setGoneProbe(() => null);
  installDeletedMedia(document);
  document.body.innerHTML = `<img class="media" src="file:///work/out/plot.png" alt="plot">`;
  fail(document.querySelector("img")!);
  document.body.append(attachmentStrip([{ name: "a.png", kind: "image", url: "file:///work/a.png" }]));
  fail(document.querySelector("img.thumb")!);
  await settle();
  expect(probed).toEqual([]);
  expect(document.querySelector("img.media")).not.toBeNull();
  expect(document.querySelector(".file-chip.missing")).not.toBeNull();
  expect(document.querySelector(".file-chip.gone")).toBeNull();
});
