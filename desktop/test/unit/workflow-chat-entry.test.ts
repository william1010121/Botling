// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { ShellMessage } from "../../src/renderer/chat-frame/protocol";

const frame = vi.hoisted(() => ({
  receive: [] as Array<(message: ShellMessage) => void>,
  recover: vi.fn(),
  install: vi.fn(),
}));

vi.mock("../../../Web/src/main", () => ({}));
vi.mock("../../src/renderer/chat-frame/component-frames", () => ({}));
vi.mock("../../src/renderer/chat-frame/transport", () => ({
  toShell: () => true,
  fromShell: (receive: (message: ShellMessage) => void) => { frame.receive.push(receive); return () => {}; },
  onTransportDisconnect: () => () => {},
  nativeChat: undefined,
  installNativeShellCommands: () => {},
  setShortcutBindings: () => {},
}));
vi.mock("../../src/renderer/chat-frame/input-focus", () => ({
  installInputRecovery: () => { frame.install(); return frame.recover; },
}));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); frame.receive.length = 0; });

it.each(["", "?passiveChat=1"])("installs and handles recovery only in the regular chat document (%s)", async query => {
  vi.resetModules();
  history.replaceState(null, "", "/" + query);
  vi.stubGlobal("ccb", { setPlugins: vi.fn() });
  try {
    await import("../../src/renderer/chat-frame/entry");
    for (const receive of frame.receive) receive({ botling: "recoverFocus" });
    expect(frame.install).toHaveBeenCalledTimes(query ? 0 : 1);
    expect(frame.recover).toHaveBeenCalledTimes(query ? 0 : 1);
  } finally { history.replaceState(null, "", "/"); }
});
