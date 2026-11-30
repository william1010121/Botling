// The origin check on every IPC message from the app's renderer: a PERMISSION BOUNDARY (CS-03, CS-12).
// It stays in its own file with no Electron import so a test can drive it with plain objects.

/** The app page's origin: the one place it is written (the `app` protocol, the IPC checks and the navigation rules all use it). */
export const APP_ORIGIN = "app://botling";

/** The parts of an `ipcMain` event the check reads (an `IpcMainEvent` fits). */
export interface AppFrameEvent {
  sender: { id: number; mainFrame: unknown };
  senderFrame: { url: string } | null | undefined;
}

export interface AppFrameGuardOptions {
  /** Contents ids of the app's own windows (their shells). */
  appContents: ReadonlySet<number>;
  /** The app page's origin, e.g. `app://botling`. */
  appOrigin: string;
  /** Audit trail of what the security checks refused. */
  note(entry: string): void;
}

/**
 * Whether the message came from the app page itself: a known app window, its top frame (not a child frame), and an
 * `<origin>/` URL. A missing sender frame, another window, a child frame or any other origin is refused (and noted).
 */
export function createAppFrameGuard(options: AppFrameGuardOptions): (event: AppFrameEvent) => boolean {
  const { appContents, appOrigin, note } = options;
  return (event) => {
    const frame = event.senderFrame;
    const ok = !!frame && appContents.has(event.sender.id) && frame === event.sender.mainFrame && frame.url.startsWith(`${appOrigin}/`);
    if (!ok) note(`refused IPC from ${frame?.url ?? "an unknown frame"} (contents ${event.sender.id})`);
    return ok;
  };
}
