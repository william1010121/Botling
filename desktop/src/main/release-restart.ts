// Quitting into a downloaded release. macOS needs botlingd stopped first: Squirrel's installer (ShipIt) waits, with no
// time limit, for every running app with this app's bundle id and path, and botlingd is one (the same app run with
// `--botlingd`). The new version's window starts its own botlingd, as every window does when nothing answers.
import type { Updater } from "./updates";

/** Squirrel copies, unpacks and checks the download before the app quits; past this, the install did not happen. */
export const INSTALL_LIMIT_MS = 10 * 60_000;

export interface ReleaseRestart {
  platform: NodeJS.Platform;
  /** Stops botlingd and keeps the window from starting it again until the returned function is called. */
  core: { stopServerForInstall(): Promise<() => void> };
  updater: Pick<Updater, "ready" | "restart">;
  limitMs?: number;
}

/**
 * Elsewhere: quit and install, as before. On macOS: stop botlingd, then quit and install; this settles only when that
 * did not happen (the app quits otherwise), with why, and botlingd may be started again.
 */
export async function restartForRelease({ platform, core, updater, limitMs = INSTALL_LIMIT_MS }: ReleaseRestart): Promise<void> {
  if (platform !== "darwin") { updater.restart(); return; }
  // Before anything is stopped: `restart()` would say this only afterwards.
  if (!updater.ready) throw new Error("Nothing is downloaded yet.");
  const allowServer = await core.stopServerForInstall();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The update did not install. Quit Botling and try again.")), limitMs);
      updater.restart((error) => reject(new Error(`The update did not install: ${error.message.split("\n")[0]!.slice(0, 300)}`)));
    });
  } finally {
    clearTimeout(timer);
    allowServer();
  }
}
