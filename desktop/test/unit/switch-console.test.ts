import { expect, it, vi } from "vitest";
import { recordSwitchConsole } from "../../src/main/switch-console";

const shell = { url: "app://botling/index.html", parent: null };
const native = { url: "botling-chat://chat/chat.html?nativeHost=1", parent: null };
const child = { url: "botling-chat://chat/chat.html?passiveChat=1", parent: shell };
const plugin = { url: "botling-card://page/plugin.html", parent: shell };
const nested = { url: child.url, parent: plugin };
const web = { url: "https://example.com/", parent: null };
const sample = 'Botling perf {"mark":"switch.click","traceId":"trace","ms":0}';

it("records switch console events only from the shell, native editor and shell's own chat child", () => {
  const write = vi.fn(), note = vi.fn();
  recordSwitchConsole(sample, shell, shell, true, false, write, note);
  recordSwitchConsole(sample, child, shell, true, false, write, note);
  recordSwitchConsole(sample, native, native, false, true, write, note);
  expect(write.mock.calls).toEqual(Array(3).fill(["switch.click", { traceId: "trace", ms: 0 }]));
  write.mockClear();
  recordSwitchConsole(sample, web, web, true, false, write, note);
  recordSwitchConsole(sample, web, web, false, true, write, note);
  recordSwitchConsole(sample, native, native, false, false, write, note);
  recordSwitchConsole(sample, plugin, shell, true, false, write, note);
  recordSwitchConsole(sample, nested, shell, true, false, write, note);
  recordSwitchConsole(sample, { ...child, parent: web }, web, true, false, write, note);
  recordSwitchConsole(sample, null, shell, true, false, write, note);
  expect(write).not.toHaveBeenCalled();
  expect(note).not.toHaveBeenCalled();
});
