// @vitest-environment jsdom
// Navigation v5: in the native chat, ⌘[ / ⌘] go to the shell as commands and never reach the editor (⌘⌥1–9 went with pinned sub bots).
import { expect, it } from "vitest";

it("turns ⌘[ / ⌘] into shell commands the editor never sees, leaving the typed draft alone; ⌘⌥2 is no longer taken", async () => {
  const posted: unknown[] = [];
  (window as unknown as { botlingEditor: unknown }).botlingEditor = { post: (message: unknown) => { posted.push(message); return true; }, subscribe: () => () => {}, current: () => null };
  const { installNativeShellCommands } = await import("../../src/renderer/chat-frame/transport");
  installNativeShellCommands();
  document.body.innerHTML = "<textarea>half a thought</textarea>";
  const box = document.querySelector("textarea")!;
  const press = (init: KeyboardEventInit) => { const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }); box.dispatchEvent(event); return event; };
  const mod = navigator.platform.includes("Mac") ? { metaKey: true } : { ctrlKey: true };
  expect(press({ key: "[", code: "BracketLeft", ...mod }).defaultPrevented).toBe(true);
  expect(press({ key: "]", code: "BracketRight", ...mod }).defaultPrevented).toBe(true);
  expect(press({ key: "™", code: "Digit2", altKey: true, ...mod }).defaultPrevented).toBe(false);
  expect(posted).toEqual(["roomBack", "roomForward"].map((command) => ({ botling: "action", action: { type: "shellCommand", command } })));
  expect(box.value).toBe("half a thought");
});
