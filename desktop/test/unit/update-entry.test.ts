// The sidebar's update entry (renderer/update-entry.ts): none → available → downloading → ready, and error with a retry.
import { describe, expect, it } from "vitest";
import { combinedEntry, needsConfirm, updateEntry, updateLabel, type UpdateEntry } from "../../src/renderer/update-entry";
import type { UpdateView } from "../../src/contract";

const release = (version: string) => ({ version, name: `Botling ${version}`, url: `https://github.com/william1010121/Botling/releases/tag/v${version}`, publishedAt: null, asset: "x.zip" });
const view = (over: Partial<UpdateView> = {}): UpdateView => ({ current: "2.1.0", enabled: true, newer: release("2.1.1"), checkedAt: 1, error: null, installError: null, readyVersion: null, downloadPercent: null, ...over });
const idle = { downloading: false, error: null, failedStep: null } as const;

describe("updateEntry", () => {
  it("none: before the first answer, with the check off, nothing newer, or where this install cannot update itself", () => {
    expect(updateEntry(null, idle)).toEqual({ kind: "none" });
    expect(updateEntry(view({ enabled: false }), idle)).toEqual({ kind: "none" });
    expect(updateEntry(view({ newer: null }), idle)).toEqual({ kind: "none" });
    expect(updateEntry(view({ installError: "this is a development run, which does not update itself." }), idle)).toEqual({ kind: "none" });
  });
  it("a .deb shows its page entry; a development run shows none; an older main that says neither keeps showing none", () => {
    const deb = view({ updateBy: "page", installError: "this Linux package (.deb) cannot update itself." });
    expect(updateEntry(deb, idle)).toEqual({ kind: "page", version: "2.1.1" });
    expect(updateEntry({ ...deb, newer: null }, idle)).toEqual({ kind: "none" });
    expect(updateEntry({ ...deb, enabled: false }, idle)).toEqual({ kind: "none" });
    expect(updateEntry(view({ updateBy: "source", installError: "this is a development run, which does not update itself." }), idle)).toEqual({ kind: "none" });
    const { updateBy: _by, ...older } = deb;
    expect(updateEntry(older, idle)).toEqual({ kind: "none" });
    expect(updateEntry(view({ updateBy: "app" }), idle)).toEqual({ kind: "available", version: "2.1.1" });
  });
  it("a page that did not open says why and is retried", () => {
    expect(updateEntry(view({ updateBy: "page" }), { downloading: false, error: "no browser", failedStep: "open" })).toEqual({ kind: "error", version: "2.1.1", message: "no browser", retry: "open" });
  });
  it("a download main reports is shown, even by a window that did not start it", () => {
    expect(updateEntry(view({ downloadPercent: 40 }), idle)).toEqual({ kind: "downloading", version: "2.1.1", percent: 40 });
  });
  it("walks none → available → downloading → ready", () => {
    const steps: UpdateEntry[] = [
      updateEntry(view({ newer: null }), idle),
      updateEntry(view(), idle),
      updateEntry(view(), { ...idle, downloading: true }),
      updateEntry(view({ downloadPercent: 40 }), { ...idle, downloading: true }),
      updateEntry(view({ readyVersion: "2.1.1" }), idle),
    ];
    expect(steps).toEqual([
      { kind: "none" },
      { kind: "available", version: "2.1.1" },
      { kind: "downloading", version: "2.1.1", percent: null },
      { kind: "downloading", version: "2.1.1", percent: 40 },
      { kind: "ready", version: "2.1.1" },
    ]);
  });
  it("an error keeps the entry and says which step to retry; ready wins over a stale download", () => {
    expect(updateEntry(view(), { downloading: false, error: "offline", failedStep: "download" })).toEqual({ kind: "error", version: "2.1.1", message: "offline", retry: "download" });
    expect(updateEntry(view({ readyVersion: "2.1.1" }), { downloading: false, error: "busy", failedStep: "restart" })).toEqual({ kind: "error", version: "2.1.1", message: "busy", retry: "restart" });
    expect(updateEntry(view({ readyVersion: "2.1.1" }), { ...idle, downloading: true })).toEqual({ kind: "ready", version: "2.1.1" });
    // A version downloaded earlier than the one now offered is not ready.
    expect(updateEntry(view({ readyVersion: "2.1.0" }), idle)).toEqual({ kind: "available", version: "2.1.1" });
  });
});

describe("combinedEntry", () => {
  const dev = { pending: { cardId: "C1", version: "4.0.0 (abc1234)", warnings: [] }, installing: null, workers: 0, turns: 0 };
  it("a waiting developer build comes before a release, but not over a release that is downloading or failed", () => {
    expect(combinedEntry({ kind: "none" }, dev, null)).toEqual({ kind: "build", version: "4.0.0 (abc1234)", cardId: "C1" });
    expect(combinedEntry({ kind: "available", version: "4.1.0" }, dev, null).kind).toBe("build");
    expect(combinedEntry({ kind: "downloading", version: "4.1.0", percent: 3 }, dev, null).kind).toBe("downloading");
    expect(combinedEntry({ kind: "error", version: "4.1.0", message: "x", retry: "download" }, dev, null).kind).toBe("error");
  });
  it("without a waiting build the release entry stands, and a failed press shows only while the card waits", () => {
    expect(combinedEntry({ kind: "none" }, { pending: null, installing: null, workers: 3, turns: 1 }, "offline")).toEqual({ kind: "none" });
    expect(combinedEntry({ kind: "none" }, null, null)).toEqual({ kind: "none" });
    expect(combinedEntry({ kind: "none" }, dev, "offline")).toEqual({ kind: "error", version: "4.0.0 (abc1234)", message: "offline", retry: "install" });
  });
});

describe("updating", () => {
  const none = { kind: "none" } as const;
  it("an install under way or a release restart comes before everything, until the install's time limit", () => {
    const dev = { pending: null, installing: { version: "v", until: 100 }, workers: 0, turns: 0 };
    expect(combinedEntry(none, dev, null, null, 99)).toEqual({ kind: "updating", version: "v" });
    expect(combinedEntry(none, dev, null, null, 100)).toEqual(none);
    expect(combinedEntry({ kind: "ready", version: "4.1.0" }, null, null, "4.1.0")).toEqual({ kind: "updating", version: "4.1.0" });
    expect(updateLabel("en", { kind: "updating", version: "v" })).toBe("Updating…");
    expect(updateLabel("zh-Hant", { kind: "updating", version: "v" })).toBe("更新中…");
  });
});

describe("needsConfirm", () => {
  it("asks for a running worker, a turn or a warning, and for nothing else", () => {
    const quiet = { pending: null, installing: null, workers: 0, turns: 0 };
    expect(needsConfirm(quiet, [])).toBe(false);
    expect(needsConfirm({ ...quiet, workers: 1 }, [])).toBe(true);
    expect(needsConfirm({ ...quiet, turns: 1 }, [])).toBe(true);
    expect(needsConfirm({ ...quiet, updates: 1 }, [])).toBe(true);
    expect(needsConfirm(quiet, ["bots"])).toBe(true);
  });
});

describe("updateLabel", () => {
  it("short words in the app's language", () => {
    const of = (lang: string | null, entry: UpdateEntry) => updateLabel(lang, entry);
    expect(of("en", { kind: "available", version: "2.1.1" })).toBe("Update");
    expect(of("en", { kind: "build", version: "2.1.1", cardId: "C" })).toBe("Update");
    expect(of("en", { kind: "downloading", version: "2.1.1", percent: 40 })).toBe("40%");
    expect(of("en", { kind: "downloading", version: "2.1.1", percent: null })).toBe("Downloading");
    expect(of("en", { kind: "ready", version: "2.1.1" })).toBe("Restart");
    expect(of("en", { kind: "error", version: "2.1.1", message: "x", retry: "restart" })).toBe("Retry");
    expect(of("zh-Hant", { kind: "available", version: "2.1.1" })).toBe("更新");
    expect(of("zh-Hant", { kind: "downloading", version: "2.1.1", percent: 40 })).toBe("40%");
    expect(of("zh-Hant", { kind: "ready", version: "2.1.1" })).toBe("重啟更新");
    expect(of("zh-Hant", { kind: "error", version: "2.1.1", message: "x", retry: "download" })).toBe("重試更新");
    expect(of(null, { kind: "available", version: "2.1.1" })).toBe("Update");
  });
});
