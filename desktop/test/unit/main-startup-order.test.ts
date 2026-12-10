import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindowConstructorOptions, Session, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { permissionAllowed } from "../../src/main/permissions";
import { createHiddenWindow, createSessionHardener, runStartup, startupPlan } from "../../src/main/startup";
import { followColorScheme } from "../../src/renderer/theme";

function harness({ shot = false, trace, serverDataDir, systemDark = false }: {
  shot?: boolean; trace?: () => Promise<string>; serverDataDir?: string; systemDark?: boolean;
} = {}) {
  const events: string[] = [];
  const mark = (event: string) => () => { events.push(event); };
  const defaultSession = {} as Session;
  const paint = mark("paint backgrounds");
  const root = { dataset: {} as DOMStringMap };
  let schemeChanged: (() => void) | undefined;
  let currentSource = "system";
  const query = {
    get matches() { return currentSource === "system" ? systemDark : currentSource === "dark"; },
    addEventListener(_: "change", listener: () => void) { schemeChanged = listener; },
  };
  const nativeTheme = {
    get themeSource() { return currentSource; },
    set themeSource(source: string) {
      currentSource = source;
      mark(`theme ${source}`)();
      schemeChanged?.();
    },
    on: vi.fn((_: "updated", paintBackgrounds: () => void) => {
      mark("listen for repaint")();
      paintBackgrounds();
    }),
  };
  class Window {
    constructor({ show }: BrowserWindowConstructorOptions) {
      mark(`window show=${show}`)();
      followColorScheme(root, query);
    }
  }
  const ready = runStartup(startupPlan(
    {
      serverDataDir: shot ? undefined : serverDataDir,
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
      createWindow: () => createHiddenWindow(Window, {}),
      scheduleReleaseChecks: mark("release checks"),
    },
    trace ? {
      open: () => { mark("open trace")(); return trace(); },
      assign: (writer) => mark(`assign trace ${writer}`)(),
      failed: (error) => mark(`trace failed: ${String(error)}`)(),
    } : undefined,
  ));
  return { events, ready, nativeTheme, paint, root };
}

const APP_SETUP = ["app.ready", "menu", "theme dark", "listen for repaint", "paint backgrounds", "harden default session", "protocol handlers"];
const SHELL_SETUP = ["activate listener", "core.start mark", "core starts", "window show=false", "release checks"];

it("starts the shell in order without yielding when there is no synthetic trace", async () => {
  const { ready, events, nativeTheme, paint } = harness();
  const startup = ready();

  expect(events).toEqual([...APP_SETUP, "recovery.done", ...SHELL_SETUP]);
  expect(nativeTheme.on).toHaveBeenCalledWith("updated", paint);
  await startup;
});

it.each([
  { saved: "light", systemDark: true, expected: "light" },
  { saved: "system", systemDark: false, expected: "light" },
  { saved: "system", systemDark: true, expected: "dark" },
  { saved: undefined, systemDark: false, expected: "dark" },
  { saved: "sepia", systemDark: false, expected: "dark" },
])("first-load appearance with saved $saved and system dark=$systemDark", async ({ saved, systemDark, expected }) => {
  const serverDataDir = mkdtempSync(join(tmpdir(), "botling-app-theme-"));
  try {
    writeFileSync(join(serverDataDir, "settings.json"), JSON.stringify({ appTheme: saved }));
    const { ready, nativeTheme, root } = harness({ serverDataDir, systemDark });
    await ready();

    const selected = saved === "light" || saved === "system" ? saved : "dark";
    expect(nativeTheme.themeSource).toBe(selected);
    expect(root.dataset.theme).toBe(expected);
    nativeTheme.themeSource = "light";
    nativeTheme.themeSource = "dark";
    nativeTheme.themeSource = selected;
    expect(root.dataset.theme).toBe(expected);
  } finally {
    rmSync(serverDataDir, { recursive: true, force: true });
  }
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

it("ignores values returned by ordinary startup steps", async () => {
  const events: string[] = [];
  const done = runStartup([
    { kind: "run", run: () => events.push("number") },
    { kind: "run", run: () => {
      events.push("timer");
      const handle = setTimeout(() => {}, 0);
      clearTimeout(handle);
      return handle;
    } },
    { kind: "run", run: () => events.push("continue") },
  ])();

  expect(events).toEqual(["number", "timer", "continue"]);
  await done;
});

it("rejects a failing ordinary step and leaves later steps untouched", async () => {
  const next = vi.fn();
  const ready = runStartup([
    { kind: "run", run: () => { throw new Error("startup failed"); } },
    { kind: "run", run: next },
  ]);
  await expect(ready()).rejects.toThrow("startup failed");
  expect(next).not.toHaveBeenCalled();
});

it("forces a hidden window even if a caller includes a visible option", () => {
  class Window {
    constructor(readonly options: BrowserWindowConstructorOptions) {}
  }
  const requested = { show: true, width: 800 };
  expect(createHiddenWindow(Window, requested).options).toEqual({ show: false, width: 800 });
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
  const note = vi.fn();
  const harden = createSessionHardener((contents) => contents === owner, permissionAllowed, note);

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
  const logged = [["denied permission fullscreen for " + origin], ["blocked a download"]];
  expect(note.mock.calls).toEqual([...logged, ...logged]);
});
