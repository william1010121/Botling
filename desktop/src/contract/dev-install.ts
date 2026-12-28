// A developer build waiting for the user's answer (botling.dev's `<install-build>` card), as the app's own shell sees it:
// what the sidebar's Update button reads (`devInstall.view`) and presses (`devInstall.install`). Both are the user's
// own, from this machine's window: no plugin may be granted or send them (USER_ONLY_COMMAND_TYPES).
import { z } from "zod";

/** The card's cautions: it changes what bots are told or allowed to do, that cannot be told, or it was built from uncommitted changes. */
export const DevInstallWarning = z.enum(["bots", "unknown", "dirty"]);
export type DevInstallWarning = z.infer<typeof DevInstallWarning>;

/** What the plugin says about the build on its card. */
export const DevInstallMeta = z.object({ version: z.string().min(1).max(200), warnings: z.array(DevInstallWarning).max(3) });
export type DevInstallMeta = z.infer<typeof DevInstallMeta>;

export interface DevInstallView {
  /** The card still waiting for an answer (null: none); `cardId` is its line in the main bot's chat. */
  pending: (DevInstallMeta & { cardId: string }) | null;
  /** An install card was confirmed and nothing has said it failed: the app is about to quit. `until` (ms) is when to stop believing that. */
  installing: { version: string; until: number } | null;
  /** What a restart now would interrupt: workers running, and bots in a turn. */
  workers: number;
  turns: number;
  /** Engine programs being updated (`doctor.update`), which a restart would cut off. Absent: none, or an older server. */
  updates?: number;
}
