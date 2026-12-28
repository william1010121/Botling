// Stops the botlingd of this app's own server folder from the window, the way `botlingd stop` does: SIGTERM to the
// holder of the folder's lock, then a wait until that process is gone. Never SIGKILL, never by name.
import { lockHolderGone, readLockHolder } from "../core/store/data-dir-lock";

/** As long as `botlingd stop` waits. */
export const STOP_BOTLINGD_MS = 60_000;
const POLL_MS = 100;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

/** The botlingd that holds `serverDir` now, from its lock; null: none, or another program's (`botlingd restore`). */
export function botlingdHolder(serverDir: string) {
  const holder = readLockHolder(serverDir);
  return !holder || holder.app !== "botlingd" || holder.pid <= 1 || holder.pid === process.pid || lockHolderGone(holder) ? null : holder;
}

/**
 * True once the botlingd that held `serverDir` has exited; false when no botlingd holds it (no record, a stale one, or
 * another program's: `botlingd restore`). Throws when it could not be signalled or is still there after `timeoutMs`.
 */
export async function stopBotlingd(serverDir: string, timeoutMs = STOP_BOTLINGD_MS): Promise<boolean> {
  const holder = botlingdHolder(serverDir);
  if (!holder) return false;
  try { process.kill(holder.pid, "SIGTERM"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw new Error(`Botling's background service (pid ${holder.pid}) could not be stopped: ${(error as Error).message}`);
  }
  const until = Date.now() + timeoutMs;
  while (alive(holder.pid)) {
    if (Date.now() >= until) {
      const waited = `did not stop within ${Math.round(timeoutMs / 1000)} s, so nothing was installed`;
      throw new Error(`Botling's background service (pid ${holder.pid}) ${waited}. Try again in a minute, or restart this computer.`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return true;
}
