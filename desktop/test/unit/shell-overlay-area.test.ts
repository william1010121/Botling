// @vitest-environment jsdom
// A shell overlay that says which box it covers (the auto-hide title bar) hides only the native views under that box. Hovering the
// title strip used to hide the browser page beside the chat and blank the native chat at once, so the main screen was drawn again
// on every hover. jsdom only: no window, no focus taken.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ShellOverlay, shellOverlayActive, shellOverlayRevealImmediately } from "../../src/renderer/ShellOverlay";
import { observeEditorLayout } from "../../src/renderer/editor-surface";
import { pageBounds } from "../../src/renderer/BrowserPane";
import { editorBridge } from "../../src/preload/editor-bridge";
import { EDITOR_CHANNEL } from "../../src/editor-host-wire";

type Box = { x: number; y: number; width: number; height: number };
const bar: Box = { x: 240, y: 0, width: 600, height: 44 };
const chat: Box = { x: 240, y: 24, width: 600, height: 700 };
const browser: Box = { x: 840, y: 0, width: 400, height: 700 };

const roots: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of roots.splice(0)) await stop();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  delete (window as { botling?: unknown }).botling;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function overlay(props: Parameters<typeof ShellOverlay>[0]) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(ShellOverlay, props)));
  const stop = async () => { await act(async () => root.unmount()); };
  roots.push(stop);
  return stop;
}

it("an overlay with an area covers only the boxes it meets; with no area, or an area it cannot measure, it covers every box", async () => {
  const stop = await overlay({ area: () => bar, children: null });
  expect(shellOverlayActive()).toBe(true);
  expect(shellOverlayActive(chat)).toBe(true);
  expect(shellOverlayActive(browser)).toBe(false);
  // Touching edges do not overlap.
  expect(shellOverlayActive({ x: 240, y: 44, width: 600, height: 100 })).toBe(false);
  expect(shellOverlayActive({ x: 0, y: 0, width: 240, height: 100 })).toBe(false);
  await stop();
  expect(shellOverlayActive(chat)).toBe(false);

  const unmeasured = await overlay({ area: () => null, children: null });
  expect(shellOverlayActive(browser)).toBe(true);
  await unmeasured();
  await overlay({ children: null });
  expect(shellOverlayActive(browser)).toBe(true);
});

it("an area that throws or is not a finite box covers every box (fail closed)", async () => {
  const broken = await overlay({ area: () => { throw new Error("not laid out"); }, children: null });
  expect(shellOverlayActive(browser)).toBe(true);
  expect(shellOverlayActive(chat)).toBe(true);
  await broken();
  expect(shellOverlayActive(browser)).toBe(false);
  await overlay({ area: () => ({ x: Number.NaN, y: 0, width: 600, height: 44 }), children: null });
  expect(shellOverlayActive(browser)).toBe(true);
});

it("an open overlay asks its latest area getter, not the one it was first drawn with", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(async () => { await act(async () => root.unmount()); });
  await act(async () => root.render(createElement(ShellOverlay, { area: () => bar, children: null })));
  expect(shellOverlayActive(browser)).toBe(false);
  await act(async () => root.render(createElement(ShellOverlay, { area: () => browser, children: null })));
  expect(shellOverlayActive(browser)).toBe(true);
  expect(shellOverlayActive(chat)).toBe(false);
});

it("reveal-at-once applies only to the boxes the overlay covers", async () => {
  await overlay({ area: () => bar, revealImmediately: true, children: null });
  expect(shellOverlayRevealImmediately(chat)).toBe(true);
  expect(shellOverlayRevealImmediately(browser)).toBe(false);
  expect(shellOverlayRevealImmediately()).toBe(true);
});

it("the browser page keeps its bounds while only the title bar's box is covered", async () => {
  await overlay({ area: () => bar, children: null });
  expect(pageBounds(browser)).toEqual(browser);
  expect(pageBounds({ x: 300, y: 10, width: 400, height: 500 })).toBeNull();
  expect(pageBounds({ ...browser, width: 1 })).toBeNull();
  await overlay({ children: null });
  expect(pageBounds(browser)).toBeNull();
});

it("the native chat is not occluded by an overlay away from it, and is when the overlay meets it", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const send = vi.fn();
  const bridge = editorBridge({ on: (channel: string, fn: (...args: unknown[]) => void) => listeners.set(channel, fn), send } as never, "shell");
  const stamp = { surfaceId: "surface", documentGeneration: "document" };
  const holder = document.createElement("div");
  document.body.append(holder);
  vi.spyOn(holder, "getBoundingClientRect").mockReturnValue(chat as DOMRect);
  const stop = observeEditorLayout(holder, bridge, () => true);
  listeners.get(EDITOR_CHANNEL.bound)!({}, stamp);
  expect(send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.layout, { stamp, bounds: chat });
  const away = await overlay({ area: () => ({ x: 0, y: 0, width: 200, height: 44 }), children: null });
  expect(send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.layout, { stamp, bounds: chat });
  await away();
  await overlay({ area: () => bar, children: null });
  expect(send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.layout, { stamp, bounds: chat, occluded: true });
  stop();
});

it("the native chat is told to hide at once only by an overlay that asks for it over the chat's own box", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const send = vi.fn();
  const bridge = editorBridge({ on: (channel: string, fn: (...args: unknown[]) => void) => listeners.set(channel, fn), send } as never, "shell");
  const stamp = { surfaceId: "surface", documentGeneration: "document" };
  const holder = document.createElement("div");
  document.body.append(holder);
  vi.spyOn(holder, "getBoundingClientRect").mockReturnValue(chat as DOMRect);
  const stop = observeEditorLayout(holder, bridge, () => true);
  listeners.get(EDITOR_CHANNEL.bound)!({}, stamp);
  const away = await overlay({ area: () => ({ x: 0, y: 0, width: 200, height: 44 }), revealImmediately: true, children: null });
  expect(send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.layout, { stamp, bounds: chat });
  // A plain overlay over the chat, beside one that wants an immediate hide elsewhere: the chat is hidden by its picture, not at once.
  const plain = await overlay({ area: () => bar, children: null });
  expect(send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.layout, { stamp, bounds: chat, occluded: true });
  await plain();
  await away();
  await overlay({ area: () => bar, revealImmediately: true, children: null });
  expect(send).toHaveBeenLastCalledWith(EDITOR_CHANNEL.layout, { stamp, bounds: chat, occluded: true, revealImmediately: true });
  stop();
});
