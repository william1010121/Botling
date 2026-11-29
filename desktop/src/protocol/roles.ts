// Botling 3 wire protocol v1 (single-machine): which side may send what (protocol-v1.md §5.4, D24).
// A message outside the sender's role ends the session with `bye{reason: "role"}`.
import type { WireMessageType } from "./messages-m3";

/** Who sends a frame on a local session. */
export type Sender = "fe" | "server";

export interface RoleRule {
  /** FE → server. */
  fe: boolean;
  /** server → FE. */
  server: boolean;
  /** Only on the local socket (the desktop window and its own server, §6.1). */
  localOnly?: true;
}

const rule = (fe: boolean, server: boolean, extra: Partial<RoleRule> = {}): RoleRule => ({ fe, server, ...extra });

const ROLE_ROWS = {
  hello: rule(true, false),
  welcome: rule(false, true),
  sub: rule(true, false),
  unsub: rule(true, false),
  ack: rule(true, false),
  history: rule(true, false),
  "history.page": rule(false, true),
  batch: rule(false, true),
  snap: rule(false, true),
  "sub.error": rule(false, true, { localOnly: true }),
  reset: rule(false, true),
  live: rule(false, true),
  "live.resync": rule(true, false),
  cmd: rule(true, false),
  cancel: rule(true, false),
  "cmd.result": rule(false, true),
  "cmd.retry": rule(false, true),
  "cancel.noted": rule(false, true),
  rows: rule(false, true),
  ping: rule(true, true),
  bye: rule(true, true),
  req: rule(true, false),
  res: rule(false, true),
  "res.part": rule(false, true),
  admin: rule(true, false, { localOnly: true }),
  "content.find": rule(true, false, { localOnly: true }),
  "content.found": rule(false, true, { localOnly: true }),
  "content.open": rule(true, false, { localOnly: true }),
  "content.file": rule(false, true, { localOnly: true }),
  "content.gone": rule(false, true),
  "shell.screenshot": rule(false, true, { localOnly: true }),
  "shell.browser": rule(false, true, { localOnly: true }),
  "shell.install": rule(false, true, { localOnly: true }),
  "shell.quit": rule(false, true, { localOnly: true }),
  "shell.seal": rule(false, true, { localOnly: true }),
  "shell.open": rule(false, true, { localOnly: true }),
  "shell.done": rule(true, false, { localOnly: true }),
} satisfies Record<string, RoleRule>;

/** The role table, one row per message type. */
export const ROLE_TABLE: Readonly<Record<string, RoleRule>> = ROLE_ROWS;
// The table stays total: a message type of any registry without a row is a compile error here.
const _everyMessageHasARow: Record<WireMessageType, RoleRule> = ROLE_ROWS;
void _everyMessageHasARow;

export interface SessionKind {
  local: boolean;
}

/** Whether the role table knows this message type. */
export function knownType(type: string): boolean {
  return Object.hasOwn(ROLE_TABLE, type);
}

/** Why a message type may not be sent here, or null when it may. */
export function roleRefusal(type: string, sender: Sender, session: SessionKind): string | null {
  const row = Object.hasOwn(ROLE_TABLE, type) ? ROLE_TABLE[type]! : null;
  if (!row) return `unknown message "${type}"`;
  if (!row[sender]) return `a ${sender === "fe" ? "front end" : "server (to a front end)"} may not send "${type}"`;
  if (row.localOnly && !session.local) return `"${type}" is only for the local socket`;
  return null;
}
