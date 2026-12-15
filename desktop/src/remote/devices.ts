// Remote v1 (docs/remote-v1.md): a host agent's own state, in its own folder (0700, files 0600, written by rename):
//   host.json     this host: id, name, the relay address, the room key (the relay knows only its SHA-256)
//   devices.json  paired devices (a hash of each token, never the token) and pending pairing offers (a hash of each secret)
// The agent re-reads devices.json whenever it changed on disk, so `revoke` from another process takes effect at the next
// check (every call checks; the relay link checks every 2 s). Nothing here is a Botling settings file.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const PAIR_TTL_MS = 5 * 60_000;
export const DEVICE_TTL_MS = 180 * 24 * 60 * 60_000;
export const MAX_OFFERS = 5;

export const sha256hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
export const roomOfKey = (key: string): string => createHash("sha256").update(Buffer.from(key, "base64url")).digest("base64url");

export interface HostConfig { hostId: string; hostName: string; relay: string; roomKey: string }

/** Which bots of this host a device may see and act in: every bot (`"*"`), listed ids, and/or bots under one project folder. */
export interface DeviceScope { bots: "*" | string[]; project: string | null }

export interface DeviceRecord extends DeviceScope { id: string; name: string; tokenHash: string; createdAt: number; expiresAt: number; revokedAt?: number }
export interface PairOffer extends DeviceScope { hash: string; createdAt: number; expiresAt: number; usedAt?: number }

interface DevicesFile { v: 1; devices: DeviceRecord[]; offers: PairOffer[] }

/** What a pairing link carries (in the URL fragment, never sent to a server): the room, this host, the one-time secret. */
export interface PairLink { v: 1; relayRoom: string; hostId: string; hostName: string; secret: string }

export function encodePairLink(link: PairLink): string { return Buffer.from(JSON.stringify(link), "utf8").toString("base64url"); }

function writePrivate(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

/** Sets up a host's state folder (refuses one that already has a host.json). */
export function initHost(stateDir: string, options: { hostName: string; relay: string }): HostConfig {
  const dir = resolve(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, "host.json");
  if (existsSync(file)) throw new Error(`${file} exists already`);
  checkRelayAddress(options.relay);
  const config: HostConfig = { hostId: randomUUID(), hostName: options.hostName.slice(0, 60), relay: options.relay, roomKey: randomBytes(32).toString("base64url") };
  writePrivate(file, config);
  return config;
}

/** The relay address must be wss://, or ws:// to a loopback address (a local relay for tests or behind a local TLS proxy). */
export function checkRelayAddress(address: string): void {
  const url = new URL(address);
  if (url.protocol === "wss:") return;
  if (url.protocol === "ws:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")) return;
  throw new Error("the relay address must be wss:// (ws:// only to a loopback address)");
}

export function readHost(stateDir: string): HostConfig | null {
  const file = join(stateDir, "host.json");
  if (!existsSync(file)) return null;
  const config = JSON.parse(readFileSync(file, "utf8")) as HostConfig;
  checkRelayAddress(config.relay);
  return config;
}

export class DeviceStore {
  private data: DevicesFile = { v: 1, devices: [], offers: [] };
  private stamp = "";
  private readonly file: string;

  constructor(private readonly stateDir: string, private readonly now: () => number = Date.now) {
    this.file = join(stateDir, "devices.json");
    this.reload();
  }

  /** Reads devices.json again when it changed on disk (another process revoked or paired). True when it did. */
  reload(): boolean {
    let stamp = "none";
    try { const stat = statSync(this.file); stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`; } catch { /* no file yet */ }
    if (stamp === this.stamp) return false;
    this.stamp = stamp;
    this.data = stamp === "none" ? { v: 1, devices: [], offers: [] } : JSON.parse(readFileSync(this.file, "utf8")) as DevicesFile;
    return true;
  }

  private save(): void {
    writePrivate(this.file, this.data);
    const stat = statSync(this.file);
    this.stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  }

  /** A new one-time pairing secret (5 minutes; at most 5 waiting). */
  createOffer(scope: DeviceScope): { secret: string; expiresAt: number } {
    this.reload();
    const now = this.now();
    this.data.offers = this.data.offers.filter((offer) => !offer.usedAt && offer.expiresAt > now);
    if (this.data.offers.length >= MAX_OFFERS) throw new Error(`at most ${MAX_OFFERS} pairing codes may wait at once`);
    const secret = randomBytes(32).toString("base64url");
    const offer: PairOffer = { hash: sha256hex(secret), createdAt: now, expiresAt: now + PAIR_TTL_MS, bots: scope.bots, project: scope.project };
    this.data.offers.push(offer);
    this.save();
    return { secret, expiresAt: offer.expiresAt };
  }

  /** An unused, unexpired offer by its secret's hash. */
  offer(hash: string): PairOffer | null {
    this.reload();
    const offer = this.data.offers.find((item) => item.hash === hash);
    return offer && !offer.usedAt && offer.expiresAt > this.now() ? offer : null;
  }

  /**
   * Spends an offer and stores the device it pairs (called once the device acknowledged its token). Null when the offer
   * is gone meanwhile (spent by another connection, expired): nothing is stored.
   */
  completePairing(offerHash: string, name: string, token: string): DeviceRecord | null {
    this.reload();
    const offer = this.offer(offerHash);
    if (!offer) return null;
    const now = this.now();
    offer.usedAt = now;
    const device: DeviceRecord = {
      id: `d-${randomBytes(9).toString("base64url")}`, name: name.slice(0, 60), tokenHash: sha256hex(token),
      createdAt: now, expiresAt: now + DEVICE_TTL_MS, bots: offer.bots, project: offer.project,
    };
    this.data.devices.push(device);
    this.save();
    return device;
  }

  /** The valid device (not revoked, not expired) a token hash belongs to. */
  deviceByHash(hash: string): DeviceRecord | null {
    this.reload();
    const device = this.data.devices.find((item) => item.tokenHash === hash);
    return device && this.valid(device) ? device : null;
  }

  /** The device as it is now on disk, or null when it was revoked or expired. */
  current(id: string): DeviceRecord | null {
    this.reload();
    const device = this.data.devices.find((item) => item.id === id);
    return device && this.valid(device) ? device : null;
  }

  private valid(device: DeviceRecord): boolean { return !device.revokedAt && device.expiresAt > this.now(); }

  revoke(id: string): boolean {
    this.reload();
    const device = this.data.devices.find((item) => item.id === id && !item.revokedAt);
    if (!device) return false;
    device.revokedAt = this.now();
    this.save();
    return true;
  }

  list(): DeviceRecord[] { this.reload(); return this.data.devices.map((device) => ({ ...device })); }

  /** What the relay may admit: valid devices (until they expire) and waiting offers (until theirs). */
  allowList(): Array<{ h: string; exp: number }> {
    this.reload();
    const now = this.now();
    return [
      ...this.data.devices.filter((device) => this.valid(device)).map((device) => ({ h: device.tokenHash, exp: device.expiresAt })),
      ...this.data.offers.filter((offer) => !offer.usedAt && offer.expiresAt > now).map((offer) => ({ h: offer.hash, exp: offer.expiresAt })),
    ];
  }
}

/** Whether a device's scope lets it see this bot (by id, and by project folder when it has one). */
export function inScope(scope: DeviceScope, bot: { id: string; folder?: string | null }): boolean {
  if (scope.bots !== "*" && !scope.bots.includes(bot.id)) return false;
  if (scope.project) {
    const root = scope.project.endsWith("/") ? scope.project : `${scope.project}/`;
    const folder = bot.folder ? (bot.folder.endsWith("/") ? bot.folder : `${bot.folder}/`) : "";
    if (!folder.startsWith(root)) return false;
  }
  return true;
}
