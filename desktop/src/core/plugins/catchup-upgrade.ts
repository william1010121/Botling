// The external Catch-up keeps the same storage and setting names. Only a direct upgrade
// from a core that predates the built-in plugin has root-level data to take over.
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function readLegacy(path: string) {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1) throw new Error("Unexpected legacy file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("Legacy file changed");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

function object(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}

// Publish a complete copy only if no destination exists. A crash before the link leaves
// the source intact; a crash after it leaves the complete cache in place for the retry.
function copySummaries(root: string) {
  const parent = join(root, "plugin-data"), dir = join(parent, "botling.catchup");
  for (const path of [parent, dir]) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw new Error("Unexpected storage folder");
  }
  const target = join(dir, "summaries.json");
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isFile()) return;
  if (existing) throw new Error("Unexpected summaries file");
  const text = readLegacy(join(root, "catchup-summaries.json"));
  if (text === null) return;
  object(text);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync.native(dir) !== dir) throw new Error("Unexpected storage folder");
  const storage = lstatSync(dir);
  const temp = join(dir, `.summaries-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  const sameFile = () => {
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (!folder?.isDirectory() || folder.ino !== storage.ino || folder.dev !== storage.dev || realpathSync.native(dir) !== dir) return false;
    const opened = fstatSync(fd), current = lstatSync(temp, { throwIfNoEntry: false });
    return !!current?.isFile() && opened.isFile() && opened.ino === current.ino && opened.dev === current.dev;
  };
  try {
    if (!sameFile()) throw new Error("Unexpected staging file");
    writeFileSync(fd, text);
    fsyncSync(fd);
    if (!sameFile()) throw new Error("Staging file changed");
    try { linkSync(temp, target); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(target).isFile()) throw error;
    }
  } finally {
    // A failed identity check can mean the path now belongs to someone else.
    try { if (sameFile()) unlinkSync(temp); } finally { closeSync(fd); }
  }
}

/** Only these eight legacy preferences belong to Catch-up. Match the shipped migrate.ts conversion. */
export function catchupUpgrade(dataDir: string) {
  const root = realpathSync.native(dataDir);
  copySummaries(root);
  const raw = object(readLegacy(join(root, "settings.json")) ?? "{}");
  const settings: Record<string, string | boolean | number> = {};
  const set = (key: string, value: string | boolean | number) => { settings[`botling.catchup.${key}`] = value; };
  if (typeof raw.catchUpEnabledChoice === "boolean") set("unread", raw.catchUpEnabledChoice);
  if (typeof raw.intervalSummaryEnabledChoice === "boolean") set("interval", raw.intervalSummaryEnabledChoice);
  const clamp = (n: unknown) => typeof n === "number" && Number.isFinite(n) ? Math.min(50, Math.max(1, Math.round(n))) : null;
  const unread = clamp(raw.catchUpThresholdChoice), interval = clamp(raw.intervalSummaryThresholdChoice);
  if (unread !== null) set("unreadThreshold", unread);
  if (interval !== null) set("intervalThreshold", interval);
  const customized = typeof raw.summaryThresholdsCustomizedChoice === "boolean" ? raw.summaryThresholdsCustomizedChoice
    : (unread ?? 3) !== 3 || (interval ?? 3) !== 3;
  if (customized) set("customThresholds", true);
  if (typeof raw.catchUpModelChoice === "string" && raw.catchUpModelChoice.trim()) {
    set("model", raw.catchUpModelChoice.trim());
    set("engine", raw.catchUpModelEngine === "claude" || raw.catchUpModelEngine === "agy" ? raw.catchUpModelEngine : "codex");
  }
  if (typeof raw.summaryPromptChoice === "string" && raw.summaryPromptChoice.trim()) set("prompt", raw.summaryPromptChoice);
  return settings;
}
