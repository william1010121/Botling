import type { BrowserWindowConstructorOptions, Session, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { permissionAllowed } from "../../src/main/permissions";
import { createHiddenWindow, createSessionHardener, runStartup, startupPlan } from "../../src/main/startup";

function harness({ shot = false, trace }: { shot?: boolean; trace?: () => Promise<string> } = {}) {
  const events: string[] = [];
  const mark = (event: string) => () => { events.push(event); };
  const defaultSession = {} as Session;
  const paint = mark("paint backgrounds");
  const nativeTheme = {
    set themeSource(source: string) { mark(`theme ${source}`)(); },
    on: vi.fn((_: "updated", paintBackgrounds: () => void) => {
      mark("listen for repaint")();
      paintBackgrounds();
    }),
  };
  class Window {
    constructor({ show }: BrowserWindowConstructorOptions) { mark(`window show=${show}`)(); }
  }
  const ready = runStartup(startupPlan(
    {
      markReady: mark("app.ready"),
      applyMenu: mark("menu"),
      nativeTheme,
      paintBackgrounds: paint,
      session: { defaultSession },
      hardenSession: (target) => {
        expect(target).toBe(defaultSession);
        mark("harden default session")();
      },
      serveApp: mark("protocol handlers"),
      startShot: shot ? () => { mark("shot")(); createHiddenWindow(Window, { webPreferences: { offscreen: true } }); } : undefined,
    },
    {
      markRecovered: mark("recovery.done"),
      registerActivate: mark("activate listener"),
      markCoreStart: mark("core.start mark"),
      core: { start: mark("core starts") },
      applySavedSettings: mark("settings.get"),
      createWindow: () => createHiddenWindow(Window, {}),
      scheduleReleaseChecks: mark("release checks"),
    },
    trace ? {
      open: () => { mark("open trace")(); return trace(); },
      assign: (writer) => mark(`assign trace ${writer}`)(),
      failed: (error) => mark(`trace failed: ${String(error)}`)(),
    } : undefined,
  ));
  return { events, ready, nativeTheme, paint };
}

const APP_SETUP = ["app.ready", "menu", "theme dark", "listen for repaint", "paint backgrounds", "harden default session", "protocol handlers"];
const SHELL_SETUP = ["activate listener", "core.start mark", "core starts", "settings.get", "window show=false", "release checks"];

it("starts the shell in order without yielding when there is no synthetic trace", async () => {
  const { ready, events, nativeTheme, paint } = harness();
  const startup = ready();

  expect(events).toEqual([...APP_SETUP, "recovery.done", ...SHELL_SETUP]);
  expect(nativeTheme.on).toHaveBeenCalledWith("updated", paint);
  await startup;
});

it("starts a hidden shot window and skips the shell, even when a trace was supplied", async () => {
  const trace = vi.fn(async () => "writer");
  const { ready, events } = harness({ shot: true, trace });
  await ready();

  expect(events).toEqual([...APP_SETUP, "shot", "window show=false"]);
  expect(trace).not.toHaveBeenCalled();
});

it("waits for the synthetic trace before starting the core or creating a window", async () => {
  let resolveTrace!: (writer: string) => void;
  const pending = new Promise<string>((resolve) => { resolveTrace = resolve; });
  const { ready, events } = harness({ trace: () => pending });
  const startup = ready();
  expect(events).toEqual([...APP_SETUP, "recovery.done", "open trace"]);

  resolveTrace("writer");
  await startup;
  expect(events).toEqual([...APP_SETUP, "recovery.done", "open trace", "assign trace writer", ...SHELL_SETUP]);
});

it("continues startup when the synthetic trace cannot open", async () => {
  const { ready, events } = harness({ trace: async () => { throw new Error("cannot open"); } });
  await ready();

  expect(events).toEqual([...APP_SETUP, "recovery.done", "open trace", "trace failed: Error: cannot open", ...SHELL_SETUP]);
});

function fakeSession() {
  return {
    setPermissionRequestHandler: vi.fn<Session["setPermissionRequestHandler"]>(),
    setPermissionCheckHandler: vi.fn<Session["setPermissionCheckHandler"]>(),
    on: vi.fn<(event: "will-download", listener: (event: { preventDefault(): void }) => void) => void>(),
  };
}

it("installs request, check and download guards once per hardened session", () => {
  const first = fakeSession();
  const second = fakeSession();
  const origin = "app://botling/index.html";
  const owner = { getURL: () => origin } as WebContents;
  const foreign = { getURL: () => origin } as WebContents;
  const harden = createSessionHardener((contents) => contents === owner, permissionAllowed, vi.fn());

  const firstSession = first as unknown as Session;
  harden(firstSession);
  harden(firstSession);
  harden(second as unknown as Session);

  for (const target of [first, second]) {
    expect(target.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(target.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(target.on).toHaveBeenCalledTimes(1);
    const request = target.setPermissionRequestHandler.mock.calls[0]![0]!;
    const check = target.setPermissionCheckHandler.mock.calls[0]![0]!;
    const callback = vi.fn();
    request(owner, "fullscreen", callback, { isMainFrame: true, requestingUrl: origin });
    request(foreign, "fullscreen", callback, { isMainFrame: true, requestingUrl: origin });
    expect(callback.mock.calls).toEqual([[true], [false]]);
    expect(check(owner, "fullscreen", origin, { isMainFrame: true })).toBe(true);
    expect(check(foreign, "fullscreen", origin, { isMainFrame: true })).toBe(false);
    const [event, download] = target.on.mock.calls[0]!;
    expect(event).toBe("will-download");
    const preventDefault = vi.fn();
    download({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  }
});
