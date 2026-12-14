// The satellite's peer request dispatcher (design P, docs/remote-server-ssh.md "`peer` requests"): a `req` on a peer
// session carrying a `peer`-scope command is answered here, by one handler per command type.
//
// Each card adds its handler as one entry of `PEER_HANDLERS` and touches nothing else here:
//   R10 `peer.worker.start` / `peer.worker.status`, R11 `peer.worker.send` / `peer.worker.cancel`,
//   R14 `peer.worker.approve`, R17 `peer.content.read`.
// A command without an entry is refused (`bad_request`, "not offered"), and the peer `welcome` declares only what has
// an entry (satellite.ts `capabilities`), so the primary never offers what this satellite cannot do.
//
// Every request is checked again here, where it runs, not only at hello (CS-02, CS-12): the command is a `peer`
// command, this satellite still serves the session's primary (satellite.json read now) and the session's `peer.token`
// is still the current one (a new setup run mints a new token; links opened with the old one are refused from then on).
// Free text from the primary that a handler may log or put in a prompt as a name or reason is made one clean line here
// first (L-004): `peer.worker.approve.reason` reaches its handler with control characters escaped.
import type { z } from "zod";
import {
  ContractError, PEER_COMMAND_TYPES, PeerApproveResult, PeerCancelResult, PeerReadResult, PeerSendResult, PeerStartResult,
  PeerStatusResult, type Command, type WireError,
} from "../../contract";
import { commandScope } from "../../protocol/scopes";
import type { SatelliteConfig } from "./config";
import { contentReadHandler } from "./content";

export type PeerCommandType = (typeof PEER_COMMAND_TYPES)[number];
export type PeerCommandOf<T extends PeerCommandType> = Extract<Command, { type: T }>;
export type PeerCommand = PeerCommandOf<PeerCommandType>;

/** What a handler knows about the request: the primary that asked (its serverId). */
export interface PeerContext {
  readonly primary: string;
}

/** What a handler is made from: the satellite's configuration as it is now, its data folder and its log. */
export interface PeerHost {
  readonly dataDir: string;
  /** `satellite.json` read now; null when it is gone or broken (the handler refuses). */
  config(): SatelliteConfig | null;
  log(line: string): void;
}

export type PeerHandler<T extends PeerCommandType> = (cmd: PeerCommandOf<T>, context: PeerContext) => Promise<unknown>;
export type PeerHandlerTable = { readonly [T in PeerCommandType]?: (host: PeerHost) => PeerHandler<T> };

/**
 * The peer handlers, one entry per command type (R10, R11, R14, R17 each add theirs). Empty until then: every peer
 * command is refused as not offered.
 */
export const PEER_HANDLERS: PeerHandlerTable = {
  "peer.content.read": (host) => contentReadHandler(host),
};

/** The answer each command's handler must give; a handler answer that does not match is not sent (`internal`). */
const PEER_RESULTS: { readonly [T in PeerCommandType]: z.ZodType } = {
  "peer.worker.start": PeerStartResult,
  "peer.worker.send": PeerSendResult,
  "peer.worker.cancel": PeerCancelResult,
  "peer.worker.status": PeerStatusResult,
  "peer.worker.approve": PeerApproveResult,
  "peer.content.read": PeerReadResult,
};

/** The session's standing, checked again on every request: whose link it is and which `peer.token` opened it. */
export interface PeerGrant {
  readonly primary: string;
  /** Whether the token that opened this session is still the satellite's current `peer.token`. */
  tokenCurrent(): boolean;
}

export type PeerAnswer = { ok: true; result: unknown } | { ok: false; error: WireError };

type StoredHandler = (cmd: PeerCommand, context: PeerContext) => Promise<unknown>;

/** The most characters `peerCleanLine` keeps (`peer.worker.approve.reason`'s own cap). */
const CLEAN_LINE_MAX = 2_000;

/**
 * Outside text as one clean line (L-004): every control character (line breaks, ESC, NUL, …) and U+2028 / U+2029 is
 * written as its `\uXXXX` escape, and the result is cut to `max` characters (ending in "…").
 */
export function peerCleanLine(text: string, max = CLEAN_LINE_MAX): string {
  const escaped = text.replace(/[\p{Cc}\u2028\u2029]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const chars = Array.from(escaped);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : escaped;
}

/** The command a handler sees: the free-text fields made one clean line (L-004). */
function cleaned(cmd: PeerCommand): PeerCommand {
  if (cmd.type === "peer.worker.approve" && cmd.reason !== undefined) return { ...cmd, reason: peerCleanLine(cmd.reason) };
  return cmd;
}

const refuse = (code: WireError["code"], message: string): PeerAnswer => ({ ok: false, error: { code, message: message.slice(0, 2_000) } });

export class PeerDispatcher {
  private readonly handlers = new Map<string, StoredHandler>();

  constructor(private readonly host: PeerHost, table: PeerHandlerTable = PEER_HANDLERS) {
    for (const type of PEER_COMMAND_TYPES) {
      const make = Object.hasOwn(table, type) ? table[type] : undefined;
      if (make) this.handlers.set(type, make(host) as unknown as StoredHandler);
    }
  }

  /** Whether this satellite answers `type` (what its `welcome.peer` capabilities declare). */
  offers(type: PeerCommandType): boolean { return this.handlers.has(type); }

  /** Answers one peer request; every refusal is an error answer, never a skipped check (L-009). */
  async dispatch(cmd: Command, grant: PeerGrant): Promise<PeerAnswer> {
    if (commandScope(cmd) !== "peer") return refuse("forbidden", `a peer link may not ask "${cmd.type}"`);
    const config = this.host.config();
    if (!config) return refuse("forbidden", "this satellite has no valid satellite.json; it serves no primary");
    if (config.primary !== grant.primary) return refuse("forbidden", "this satellite serves another primary");
    if (!grant.tokenCurrent()) return refuse("forbidden", "peer.token changed (setup ran again); dial again with the new token");
    const handler = this.handlers.get(cmd.type);
    if (!handler) return refuse("bad_request", `this satellite does not offer "${cmd.type}"`);
    let result: unknown;
    try {
      result = await handler(cleaned(cmd as PeerCommand), { primary: grant.primary });
    } catch (error) {
      if (error instanceof ContractError) return { ok: false, error: error.toWire() };
      this.host.log(`peer: ${cmd.type} failed: ${peerCleanLine(error instanceof Error ? error.message : String(error), 500)}`);
      return refuse("internal", `the satellite could not answer "${cmd.type}"`);
    }
    const schema = PEER_RESULTS[cmd.type as PeerCommandType];
    const parsed = schema.safeParse(result);
    if (!parsed.success) {
      this.host.log(`peer: ${cmd.type} answered outside its result schema`);
      return refuse("internal", `the satellite's answer to "${cmd.type}" was malformed`);
    }
    return { ok: true, result: parsed.data };
  }
}
