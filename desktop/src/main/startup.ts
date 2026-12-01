import type { BrowserWindowConstructorOptions, Session, WebContents } from "electron";
import type { PermissionAsk } from "./permissions";

type OwnedContents = (contents: WebContents | null | undefined) => boolean;
type PermissionAllowed = (request: PermissionAsk) => boolean;

export function createSessionHardener(
  ownedContents: OwnedContents,
  permissionAllowed: PermissionAllowed,
  note: (entry: string) => void,
): (target: Session) => void {
  const hardened = new WeakSet<Session>();
  return function hardenSession(target) {
    if (hardened.has(target)) return;
    hardened.add(target);
    target.setPermissionRequestHandler((contents, permission, callback, details) => {
      const ok = permissionAllowed({ permission, owned: ownedContents(contents), requestingUrl: details?.requestingUrl ?? contents?.getURL() ?? "" });
      if (!ok) note(`denied permission ${permission} for ${contents?.getURL() ?? "?"}`);
      callback(ok);
    });
    target.setPermissionCheckHandler((contents, permission, requestingOrigin) =>
      permissionAllowed({ permission, owned: ownedContents(contents), requestingUrl: requestingOrigin }));
    target.on("will-download", (event) => { event.preventDefault(); note("blocked a download"); });
  };
}

export function createHiddenWindow<W>(
  BrowserWindow: new (options: BrowserWindowConstructorOptions) => W,
  options: Omit<BrowserWindowConstructorOptions, "show">,
): W {
  return new BrowserWindow({ ...options, show: false });
}

interface AppSetup {
  markReady: () => void;
  applyMenu: () => void;
  nativeTheme: { themeSource: string; on(event: "updated", listener: () => void): unknown };
  paintBackgrounds: () => void;
  session: { readonly defaultSession: Session };
  hardenSession: (target: Session) => void;
  serveApp: () => void;
  startShot: (() => void) | undefined;
}

interface ShellSetup {
  markRecovered: () => void;
  registerActivate: () => void;
  markCoreStart: () => void;
  core: { start(): void };
  applySavedSettings: () => void;
  createWindow: () => void;
  scheduleReleaseChecks: () => void;
}

interface TraceSetup<T> {
  open: () => Promise<T>;
  assign: (writer: T) => void;
  failed: (error: unknown) => void;
}

type StartupStep<T> = () => void | false | TraceSetup<T>;

export function prepareApp({ markReady, applyMenu, nativeTheme, paintBackgrounds, session, hardenSession, serveApp }: AppSetup) {
  markReady();
  applyMenu();
  // The saved appearance arrives after the core starts. Until then pages and frames follow the dark default.
  nativeTheme.themeSource = "dark";
  // Windows and native chat views repaint together. Browser tab views keep their own white background.
  nativeTheme.on("updated", paintBackgrounds);
  hardenSession(session.defaultSession);
  serveApp();
}

export function startComponentShot(startShot: AppSetup["startShot"]): false | void {
  if (startShot) {
    startShot();
    return false;
  }
}

export function recoverShell<T>(markRecovered: () => void, trace: TraceSetup<T> | undefined): TraceSetup<T> | undefined {
  markRecovered();
  return trace;
}

export function openShell({ registerActivate, markCoreStart, core, applySavedSettings, createWindow }: ShellSetup) {
  registerActivate();
  markCoreStart();
  core.start();
  // Saved settings can only be read after the core starts.
  applySavedSettings();
  createWindow();
}

export function startupPlan<T>(appSetup: AppSetup, shellSetup: ShellSetup, trace: TraceSetup<T> | undefined): StartupStep<T>[] {
  return [
    () => prepareApp(appSetup),
    () => startComponentShot(appSetup.startShot),
    () => recoverShell(shellSetup.markRecovered, trace),
    () => openShell(shellSetup),
    shellSetup.scheduleReleaseChecks,
  ];
}

export function runStartup<T>(plan: readonly StartupStep<T>[]): () => Promise<void> {
  return async () => {
    for (const step of plan) {
      const result = step();
      if (result === false) return;
      // Preserve the only suspension in the ready handler, and only in synthetic trace mode.
      if (result) {
        try {
          result.assign(await result.open());
        } catch (error) {
          result.failed(error);
        }
      }
    }
  };
}
