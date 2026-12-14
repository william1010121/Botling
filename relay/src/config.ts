// The personal relay's settings (remote v1, docs/remote-v1.md). Everything comes from the command line or the
// environment; nothing is written. The defaults are closed: loopback only, and no room may open unless its id is
// listed (`rooms`), so a relay reachable by others still serves only the user's own hosts.
import { isIP } from "node:net";

export interface RelayConfig {
  /** Listen address. Default 127.0.0.1: exposing the relay (TLS proxy, 0.0.0.0) is a separate, deliberate step. */
  host: string;
  port: number;
  /** Room ids (base64url SHA-256 of a host's room key) that may open. Empty: no host can open a room. */
  rooms: string[];
  /** Folder with the built remote page (out/web-remote); null: no page is served. */
  staticDir: string | null;
  /** Browser origins allowed to open the WebSocket. Empty: only the relay's own origin. A client without Origin (a host agent) is allowed. */
  allowedOrigins: string[];
  maxFrameBytes: number;
  maxConnections: number;
  maxRooms: number;
  maxPeersPerRoom: number;
  connectsPerMinute: number;
  failedJoinsPerMinute: number;
  messagesPerSecond: number;
  messageBurst: number;
  helloTimeoutSeconds: number;
  /** A WebSocket ping goes out after this many seconds without a frame from the peer. */
  pingSeconds: number;
  /** A connection that sent nothing (not even a pong) for this long is dropped (half-open sockets, sleeping phones). */
  idleTimeoutSeconds: number;
  /** Bytes the relay may have waiting to be written to one slow connection before it drops it (backpressure). */
  maxBufferedBytes: number;
  /**
   * Addresses of the TLS proxies in front of the relay. Only a connection from one of them has its `X-Forwarded-For`
   * read (the right-most address that is not a listed proxy); any other connection is limited by its own address, so a
   * client cannot pick the address its limits are counted under. Empty (default): the header is never read.
   */
  trustedProxies: string[];
}

export const DEFAULT_CONFIG: RelayConfig = {
  host: "127.0.0.1",
  port: 8787,
  rooms: [],
  staticDir: null,
  allowedOrigins: [],
  maxFrameBytes: 2 * 1024 * 1024,
  maxConnections: 500,
  maxRooms: 50,
  maxPeersPerRoom: 20,
  connectsPerMinute: 60,
  failedJoinsPerMinute: 10,
  messagesPerSecond: 20,
  messageBurst: 60,
  helloTimeoutSeconds: 10,
  pingSeconds: 25,
  idleTimeoutSeconds: 70,
  maxBufferedBytes: 8 * 1024 * 1024,
  trustedProxies: [],
};

const ROOM = /^[A-Za-z0-9_-]{43}$/;

/** Settings from `--name value` arguments over `RELAY_*` variables over the defaults. Throws on a bad value. */
export function loadConfig(args: string[], env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    flags.set(arg.slice(2), value);
    i++;
  }
  const pick = (flag: string, variable: string): string | undefined => flags.get(flag) ?? env[variable] ?? undefined;
  const int = (flag: string, variable: string, fallback: number, min: number, max: number): number => {
    const raw = pick(flag, variable);
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`--${flag} must be an integer between ${min} and ${max}`);
    return value;
  };
  const list = (flag: string, variable: string): string[] => (pick(flag, variable) ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  const rooms = list("rooms", "RELAY_ROOMS");
  for (const room of rooms) if (!ROOM.test(room)) throw new Error(`--rooms: ${room.slice(0, 12)}… is not a room id`);
  const allowedOrigins = list("origins", "RELAY_ORIGINS");
  const trustedProxies = list("trust-proxy", "RELAY_TRUST_PROXY");
  // Literal addresses only (no "1", "true", host names or ranges): a value that is not one would trust nothing or the wrong peer.
  for (const proxy of trustedProxies) if (isIP(proxy) === 0) throw new Error(`--trust-proxy takes the proxies' IP addresses, comma separated (${proxy.slice(0, 40)} is not one)`);
  const pingSeconds = int("ping-seconds", "RELAY_PING_SECONDS", DEFAULT_CONFIG.pingSeconds, 5, 300);
  const idleTimeoutSeconds = int("idle-seconds", "RELAY_IDLE_SECONDS", DEFAULT_CONFIG.idleTimeoutSeconds, 10, 900);
  // A connection must get at least one ping (and time to answer it) before it counts as silent.
  if (idleTimeoutSeconds < pingSeconds * 2) throw new Error(`--idle-seconds (${idleTimeoutSeconds}) must be at least twice --ping-seconds (${pingSeconds})`);
  for (const origin of allowedOrigins) if (new URL(origin).origin !== origin) throw new Error(`--origins entries must be bare origins (${origin})`);
  return {
    ...DEFAULT_CONFIG,
    host: pick("host", "RELAY_HOST")?.trim() || DEFAULT_CONFIG.host,
    port: int("port", "RELAY_PORT", DEFAULT_CONFIG.port, 0, 65_535),
    rooms,
    staticDir: pick("static", "RELAY_STATIC")?.trim() || null,
    allowedOrigins,
    pingSeconds,
    idleTimeoutSeconds,
    trustedProxies,
  };
}
