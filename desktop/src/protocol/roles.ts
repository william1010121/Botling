// Botling 3 wire protocol v1 (single-machine): which side may send what (protocol-v1.md §5.4, D24).
// A message outside the sender's role ends the session with `bye{reason: "role"}`.
// A peer session (design P, docs/remote-server-ssh.md: the primary `botlingd` on a satellite) is narrower: only the rows
// with `peer`, only its own `peer:` stream, only `peer`-scope commands (`peerRefusal`).
import type { WireMessage, WireMessageType } from "./messages-m3";
import { isPeerStream, peerStreamId } from "./peer";
import { commandScope } from "./scopes";

/** Who sends a frame on a local session. */
export type Sender = "fe" | "server";

export interface RoleRule {
  /** FE → server. */
  fe: boolean;
  /** server → FE. */
  server: boolean;
  /** Only on the local socket (the desktop window and its own server, §6.1). */
  localOnly?: true;
  /**
   * Also on a peer session (primary → satellite), in the directions `fe` (the primary) and `server` (the satellite)
   * allow. A peer session is never `local`: no row is both `peer` and `localOnly`.
   */
  peer: boolean;
}

const rule = (fe: boolean, server: boolean, extra: Partial<RoleRule> = {}): RoleRule => ({ fe, server, peer: false, ...extra });
const peer = { peer: true } as const;

const ROLE_ROWS = {
  hello: rule(true, false, peer),
  welcome: rule(false, true, peer),
  sub: rule(true, false, peer),
  unsub: rule(true, false, peer),
  ack: rule(true, false, peer),
  history: rule(true, false),
  "history.page": rule(false, true),
  batch: rule(false, true, peer),
  snap: rule(false, true),
  "sub.error": rule(false, true, { localOnly: true }),
  reset: rule(false, true, peer),
  live: rule(false, true),
  "live.resync": rule(true, false),
  cmd: rule(true, false),
  cancel: rule(true, false),
  "cmd.result": rule(false, true),
  "cmd.retry": rule(false, true),
  "cancel.noted": rule(false, true),
  rows: rule(false, true),
  ping: rule(true, true, peer),
  bye: rule(true, true, peer),
  req: rule(true, false, peer),
  res: rule(false, true, peer),
  "res.part": rule(false, true, peer),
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

/** The primary a peer session belongs to: it reads only `peer:<primary>`. */
export interface PeerSession {
  primary: string;
}

export interface SessionKind {
  local: boolean;
  /** Set on a satellite's session with a primary (after `hello { as: "peer" }`) and on the primary's link to it. */
  peer?: PeerSession;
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
  if (session.peer && !row.peer) return `"${type}" is not sent on a peer link`;
  if (row.localOnly && !session.local) return `"${type}" is only for the local socket`;
  return null;
}

/** The streams a message names (its `stream`, a command's target, a welcome's `next` keys). `hello` checks its own (messages.ts). */
function streamsOf(message: WireMessage): string[] {
  const streams: string[] = [];
  if ("stream" in message) streams.push(message.stream);
  if ("slot" in message && message.slot) streams.push(message.slot.target);
  if (message.t === "welcome") streams.push(...Object.keys(message.next));
  return streams;
}

/**
 * Why a schema-valid message may not travel on this session because of the peer rules, or null when it may.
 * - A peer session names no stream but its own `peer:<primary>`, asks only `peer`-scope commands, says hello as that
 *   peer, and is welcomed with `welcome.peer`.
 * - Any other session names no `peer:` stream, sends no `peer`-scope command (as `req`, `cmd` or in a hello's outbox)
 *   and gets no `welcome.peer`.
 */
export function peerRefusal(message: WireMessage, session: SessionKind): string | null {
  const own = session.peer ? peerStreamId(session.peer.primary) : null;
  if (message.t !== "hello") {
    for (const stream of streamsOf(message)) {
      if (own === null ? isPeerStream(stream) : stream !== own) return own === null ? "a peer stream is only for a peer link" : "a peer link names only its own peer stream";
    }
  }
  switch (message.t) {
    case "hello":
      if (own !== null && (message.as !== "peer" || message.deviceId !== session.peer!.primary)) return "a peer link says hello as its own primary";
      for (const body of message.outbox) if (commandScope(body.cmd) === "peer") return `"${body.cmd.type}" is asked only on a peer link`;
      return null;
    case "cmd":
      if (commandScope(message.cmd) === "peer") return `"${message.cmd.type}" is asked only on a peer link, as a req`;
      return null;
    case "welcome":
      if ((own !== null) !== (message.peer !== undefined)) return own === null ? "welcome.peer is only for a peer link" : "a peer link is welcomed with welcome.peer";
      return null;
    case "req": {
      const isPeer = commandScope(message.cmd) === "peer";
      if (own !== null && !isPeer) return `a peer link may not ask "${message.cmd.type}"`;
      if (own === null && isPeer) return `"${message.cmd.type}" is asked only on a peer link`;
      return null;
    }
    default:
      return null;
  }
}
