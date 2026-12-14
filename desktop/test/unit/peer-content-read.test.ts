// R17 (design P, docs/remote-server-ssh.md "`peer` requests"): `peer.content.read` on a satellite reads one file of an
// allowed folder through one checked descriptor (CS-17), on real folders in a temp directory.
//
// - a symlink (out of the root or not), a folder and a FIFO under the file's name are refused, the FIFO without
//   blocking; a symlinked folder on the way out of the root is caught by the descriptor's real path (/proc/self/fd);
// - "..", an absolute path and protected names (`.env`, `.git`, `.ssh`, asked or reached through a symlink) are refused;
// - a root replaced, moved or swapped for a symlink, and a folder swapped between the check and the read, are refused;
//   a folder dropped from satellite.json while the read is under way is refused (CS-02);
// - without /proc/self/fd every read is refused (fail closed);
// - real paths (the root's, the file's, setup's) are compared as bytes: a non-UTF-8 lookalike folder is refused;
// - the largest read (256 KiB) through the real dispatcher table goes as `res.part`s within the frame limit (CS-10).
//
// Satellites are Linux only and the test host is Linux; the descriptor checks need /proc, so the file is Linux only.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as deadline } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { ContractError, type Command } from "../../src/contract";
import { PEER_READ_MAX_BYTES, PeerReadResult, PeerWelcome } from "../../src/contract/peer";
import { decodeFrame, encodeResFrames, FRAME_LIMIT, ResAssembler, type MessageOf, type SessionKind } from "../../src/protocol";
import { folderRoot, type SatelliteConfig, type SatelliteFolder } from "../../src/server/peer/config";
import { contentReadHandler, PEER_READS_RUNNING_MAX, type ContentReadOptions } from "../../src/server/peer/content";
import { PeerDispatcher, type PeerHost } from "../../src/server/peer/dispatch";
import { Satellite } from "../../src/server/peer/satellite";

const PRIMARY = "srv-11111111-2222-3333-4444-555555555555";
const PEER: SessionKind = { local: false, peer: { primary: PRIMARY } };
const BUNDLE = `4.0.0+${"a".repeat(64)}`;

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A satellite with one allowed folder `proj` (its root recorded as setup records it) and a folder outside it. */
function satellite() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "peer-r17-")));
  temps.push(base);
  const root = join(base, "proj");
  const outside = join(base, "outside");
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, "notes.txt"), "hello satellite");
  writeFileSync(join(root, "sub", "page.md"), "inside");
  writeFileSync(join(outside, "page.md"), "OUTSIDE");
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE SECRET");
  const folder: SatelliteFolder = { id: "proj", label: "proj", path: root, root: folderRoot(root)! };
  expect(folder.root).toBeTruthy();
  const state = { config: { version: 1, primary: PRIMARY, folders: [folder] } as SatelliteConfig | null };
  const host: PeerHost = { dataDir: join(base, "data"), config: () => state.config, log: () => undefined };
  return { base, root, outside, folder, state, host };
}

const readCmd = (path: string, extra: Partial<{ folder: string; offset: number; length: number }> = {}) =>
  ({ type: "peer.content.read" as const, folder: "proj", path, offset: 0, length: 1024, ...extra });

function read(host: PeerHost, path: string, extra: Parameters<typeof readCmd>[1] = {}, options: ContentReadOptions = {}) {
  return contentReadHandler(host, options)(readCmd(path, extra), { primary: PRIMARY }) as Promise<PeerReadResult>;
}

/** The refusal a read ended with (fails the test when it answered). */
async function refusal(answer: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    const result = await answer;
    throw new Error(`expected a refusal, got ${JSON.stringify(result).slice(0, 200)}`);
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    return { code: error.code, message: error.message };
  }
}

const text = (result: PeerReadResult) => Buffer.from(result.data, "base64").toString("utf8");

describe.runIf(process.platform === "linux")("R17: peer.content.read reads a file of an allowed folder", () => {
  it("answers the bytes asked (base64) and the file's size; past the end is empty", async () => {
    const { host } = satellite();
    expect(await read(host, "notes.txt")).toEqual({ data: Buffer.from("hello satellite").toString("base64"), size: 15 });
    expect(text(await read(host, "notes.txt", { offset: 6, length: 4 }))).toBe("sate");
    expect(text(await read(host, "sub/page.md"))).toBe("inside");
    expect(await read(host, "notes.txt", { offset: 15 })).toEqual({ data: "", size: 15 });
    expect(await read(host, "notes.txt", { offset: 1_000 })).toEqual({ data: "", size: 15 });
  });

  it("the largest read through the real dispatcher table goes as res.parts, each within the frame limit (CS-10)", async () => {
    const { root, host } = satellite();
    const bytes = randomBytes(PEER_READ_MAX_BYTES + 1_000);
    writeFileSync(join(root, "big.bin"), bytes);
    const dispatcher = new PeerDispatcher(host);
    expect(dispatcher.offers("peer.content.read")).toBe(true);
    const grant = { primary: PRIMARY, tokenCurrent: () => true };
    const answer = await dispatcher.dispatch({ ...readCmd("big.bin"), length: PEER_READ_MAX_BYTES } as Command, grant);
    if (!answer.ok) throw new Error(answer.error.message);
    const result = PeerReadResult.parse(answer.result);
    expect(Buffer.from(result.data, "base64").equals(bytes.subarray(0, PEER_READ_MAX_BYTES))).toBe(true);
    expect(result.size).toBe(bytes.length);

    const encoded = encodeResFrames({ t: "res", req: "r-max", ok: true, result }, "server", PEER);
    if (!encoded.ok) throw new Error(encoded.detail);
    expect(encoded.texts.length).toBeGreaterThan(1);
    const assembler = new ResAssembler();
    let whole: MessageOf<"res"> | null = null;
    for (const frame of encoded.texts) {
      expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(FRAME_LIMIT);
      const decoded = decodeFrame(frame, "server", PEER);
      if (!decoded.ok) throw new Error(decoded.detail);
      expect(decoded.message.t).toBe("res.part");
      const pushed = assembler.push(decoded.message as MessageOf<"res.part">, PEER);
      if (!pushed.ok) throw new Error(pushed.detail);
      whole = pushed.message ?? whole;
    }
    expect(whole).toMatchObject({ t: "res", req: "r-max", ok: true, result });

    const over = await dispatcher.dispatch({ ...readCmd("big.bin"), length: PEER_READ_MAX_BYTES + 1 } as Command, grant);
    expect(over.ok).toBe(false);
  });

  it("a length over 256 KiB, a bad offset or a bad folder id is refused by the handler itself", async () => {
    const { host } = satellite();
    expect(await refusal(read(host, "notes.txt", { length: PEER_READ_MAX_BYTES + 1 }))).toMatchObject({ code: "bad_request", message: expect.stringMatching(/a length of 1 to/) });
    expect(await refusal(read(host, "notes.txt", { offset: -1 }))).toMatchObject({ code: "bad_request", message: expect.stringMatching(/not an offset/) });
    expect(await refusal(read(host, "notes.txt", { folder: "../proj" }))).toMatchObject({ code: "bad_request", message: expect.stringMatching(/not a folder id/) });
  });
});

describe.runIf(process.platform === "linux")("R17: what is not a regular file of the folder is refused without blocking (CS-17)", () => {
  it("a symlink under the file's name is refused, whether it points out of the root or inside it", async () => {
    const { root, outside, host } = satellite();
    symlinkSync(join(outside, "secret.txt"), join(root, "out.txt"));
    symlinkSync(join(root, "notes.txt"), join(root, "alias.txt"));
    expect((await refusal(read(host, "out.txt"))).message).toMatch(/a symlink/);
    expect((await refusal(read(host, "alias.txt"))).message).toMatch(/a symlink/);
  });

  it("a symlinked folder on the way out of the root is caught by the descriptor's real path", async () => {
    const { root, outside, host } = satellite();
    symlinkSync(outside, join(root, "door"));
    expect(await refusal(read(host, "door/secret.txt"))).toMatchObject({ code: "forbidden", message: expect.stringMatching(/outside the folder/) });
  });

  it("a folder under the file's name is refused", async () => {
    const { host } = satellite();
    expect((await refusal(read(host, "sub"))).message).toMatch(/not a regular file/);
  });

  it("a FIFO under the file's name is refused without blocking", async () => {
    const { root, host } = satellite();
    const fifo = join(root, "pipe");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const answer = refusal(read(host, "pipe"));
    const stop = new AbortController();
    // CS-08: fixed delay kept — a failure deadline only: a passing read never waits for it (it is aborted at once).
    const late = deadline(5_000, "blocked", { signal: stop.signal }).catch(() => "aborted");
    const first = await Promise.race([answer.then(() => "answered"), late]);
    stop.abort();
    if (first === "blocked") closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); // let the blocked open return
    expect(first).toBe("answered");
    expect((await answer).message).toMatch(/not a regular file/);
  });

  it("a hard-linked file (another name elsewhere) is refused", async () => {
    const { root, outside, host } = satellite();
    linkSync(join(outside, "secret.txt"), join(root, "linked.txt"));
    expect((await refusal(read(host, "linked.txt"))).message).toMatch(/more than one link/);
  });
});

describe.runIf(process.platform === "linux")("R17: paths out of the folder and protected names are refused", () => {
  it('"..", an absolute path, an empty or "." part are refused before anything is opened', async () => {
    const { host } = satellite();
    for (const path of ["../outside/secret.txt", "sub/../../outside/secret.txt", "/etc/passwd", "sub//page.md", "./notes.txt", ""]) {
      expect(await refusal(read(host, path)), path).toMatchObject({ code: "bad_request", message: expect.stringMatching(/not a relative path/) });
    }
  });

  it(".env and other protected names are refused", async () => {
    const { root, host } = satellite();
    writeFileSync(join(root, ".env"), "TOKEN=x");
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "[core]");
    writeFileSync(join(root, "id_ed25519"), "key");
    for (const path of [".env", ".git/config", "id_ed25519"]) {
      expect(await refusal(read(host, path)), path).toMatchObject({ code: "forbidden", message: expect.stringMatching(/a protected name/) });
    }
  });

  it("a protected name asked for is refused even when it leads to a plain folder", async () => {
    const { root, host } = satellite();
    symlinkSync(join(root, "sub"), join(root, ".ssh"));
    expect((await refusal(read(host, ".ssh/page.md"))).message).toMatch(/a protected name/);
  });

  it("a protected name reached through a symlinked folder inside the root is refused", async () => {
    const { root, host } = satellite();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main");
    symlinkSync(join(root, ".git"), join(root, "meta"));
    expect((await refusal(read(host, "meta/HEAD"))).message).toMatch(/a protected name/);
  });
});

describe.runIf(process.platform === "linux")("R17: the root is the one setup checked", () => {
  it("an unknown folder id and a folder without a recorded root are refused", async () => {
    const { folder, state, host } = satellite();
    expect(await refusal(read(host, "notes.txt", { folder: "other" }))).toMatchObject({ code: "not_found", message: expect.stringMatching(/no such allowed folder/) });
    state.config = { version: 1, primary: PRIMARY, folders: [{ id: folder.id, label: folder.label, path: folder.path }] };
    expect((await refusal(read(host, "notes.txt"))).message).toMatch(/not recorded at setup/);
    state.config = null;
    expect((await refusal(read(host, "notes.txt"))).message).toMatch(/no such allowed folder/);
  });

  it("a root replaced by another folder with the same files is refused (dev:ino)", async () => {
    const { base, root, host } = satellite();
    renameSync(root, join(base, "proj-old"));
    mkdirSync(root);
    writeFileSync(join(root, "notes.txt"), "replaced");
    expect((await refusal(read(host, "notes.txt"))).message).toMatch(/not the one checked at setup/);
  });

  it("a root swapped for a symlink to it is refused", async () => {
    const { base, root, host } = satellite();
    renameSync(root, join(base, "proj-old"));
    symlinkSync(join(base, "proj-old"), root);
    expect((await refusal(read(host, "notes.txt"))).message).toMatch(/folder cannot be opened/);
  });

  it("a root whose parent was moved and symlinked back is no longer at its recorded path", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "peer-r17-")));
    temps.push(base);
    const root = join(base, "a", "proj");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "notes.txt"), "hello");
    const folder: SatelliteFolder = { id: "proj", label: "proj", path: root, root: folderRoot(root)! };
    const host: PeerHost = { dataDir: base, config: () => ({ version: 1, primary: PRIMARY, folders: [folder] }), log: () => undefined };
    expect(text(await read(host, "notes.txt"))).toBe("hello");
    renameSync(join(base, "a"), join(base, "b"));
    symlinkSync(join(base, "b"), join(base, "a"));
    expect((await refusal(read(host, "notes.txt"))).message).toMatch(/no longer at its recorded path/);
  });

  it("without /proc/self/fd every read is refused (fail closed)", async () => {
    const { base, host } = satellite();
    expect((await refusal(read(host, "notes.txt", {}, { procFd: join(base, "no-proc") }))).message).toMatch(/no \/proc\/self\/fd/);
  });
});

describe.runIf(process.platform === "linux")("R17 review: real paths are compared as bytes, never as decoded strings", () => {
  // A name that is not UTF-8 (here the byte 0xff) decodes to U+FFFD, so "r\xff" and a real "r\u{fffd}" read the same.
  const bytesPath = (...parts: (string | Buffer)[]) => Buffer.concat(parts.map((part) => typeof part === "string" ? Buffer.from(part, "utf8") : part));
  const FF = Buffer.from([0xff]);

  it("a file in a non-UTF-8 lookalike of the root, reached through a symlink, is outside the folder", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "peer-r17-")));
    temps.push(base);
    const root = join(base, "r\u{fffd}");
    mkdirSync(root);
    writeFileSync(join(root, "notes.txt"), "inside");
    const lookalike = bytesPath(`${base}/r`, FF);
    mkdirSync(lookalike);
    writeFileSync(bytesPath(lookalike, "/secret.txt"), "OUTSIDE SECRET");
    symlinkSync(lookalike, join(root, "door"));
    const folder: SatelliteFolder = { id: "proj", label: "proj", path: root, root: folderRoot(root)! };
    expect(folder.root).toBeTruthy();
    const host: PeerHost = { dataDir: base, config: () => ({ version: 1, primary: PRIMARY, folders: [folder] }), log: () => undefined };
    expect(text(await read(host, "notes.txt"))).toBe("inside");
    expect(await refusal(read(host, "door/secret.txt"))).toMatchObject({ code: "forbidden", message: expect.stringMatching(/outside the folder/) });
  });

  it("a root reached through a non-UTF-8 folder that reads like its recorded path is refused, at setup and at the read", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "peer-r17-")));
    temps.push(base);
    const real = bytesPath(`${base}/a`, FF);
    mkdirSync(bytesPath(real, "/proj"), { recursive: true });
    writeFileSync(bytesPath(real, "/proj/notes.txt"), "hello");
    symlinkSync(real, join(base, "a\u{fffd}"));
    const path = join(base, "a\u{fffd}", "proj");
    expect(folderRoot(path)).toBeNull();
    const stat = lstatSync(bytesPath(real, "/proj"), { bigint: true });
    const folder: SatelliteFolder = { id: "proj", label: "proj", path, root: { dev: String(stat.dev), ino: String(stat.ino) } };
    const host: PeerHost = { dataDir: base, config: () => ({ version: 1, primary: PRIMARY, folders: [folder] }), log: () => undefined };
    expect((await refusal(read(host, "notes.txt"))).message).toMatch(/no longer at its recorded path/);
  });
});

describe.runIf(process.platform === "linux")("R17: changes between the check and the read are refused (CS-02, CS-17)", () => {
  it("a folder on the way swapped for a symlink out of the root after the root check is refused", async () => {
    const { root, outside, host } = satellite();
    const answer = read(host, "sub/page.md", {}, {
      step: (at) => {
        if (at !== "root") return;
        renameSync(join(root, "sub"), join(root, "sub-old"));
        symlinkSync(outside, join(root, "sub"));
      },
    });
    expect((await refusal(answer)).message).toMatch(/outside the folder/);
  });

  it("a root moved away (and a new one put in its place) after the root check is read from neither", async () => {
    const { base, root, host } = satellite();
    const answer = read(host, "notes.txt", {}, {
      step: (at) => {
        if (at !== "root") return;
        renameSync(root, join(base, "proj-moved"));
        mkdirSync(root);
        writeFileSync(join(root, "notes.txt"), "the new folder");
      },
    });
    expect((await refusal(answer)).message).toMatch(/outside the folder/);
  });

  it("a folder dropped from satellite.json, or set up again with another root, during the read is refused", async () => {
    const { folder, state, host } = satellite();
    const dropped = read(host, "notes.txt", {}, { step: (at) => { if (at === "file") state.config = { version: 1, primary: PRIMARY, folders: [] }; } });
    expect((await refusal(dropped)).message).toMatch(/no longer allowed/);

    state.config = { version: 1, primary: PRIMARY, folders: [folder] };
    const otherRoot = { ...folder, root: { dev: folder.root!.dev, ino: String(BigInt(folder.root!.ino) + 1n) } };
    const resetUp = read(host, "notes.txt", {}, { step: (at) => { if (at === "file") state.config = { version: 1, primary: PRIMARY, folders: [otherRoot] }; } });
    expect((await refusal(resetUp)).message).toMatch(/no longer allowed/);

    state.config = { version: 1, primary: PRIMARY, folders: [folder] };
    expect(text(await read(host, "notes.txt"))).toBe("hello satellite");
  });
});

describe.runIf(process.platform === "linux")("R17: the recorded root stays on the satellite", () => {
  it("folderRoot records a real folder path only", () => {
    const { base, root } = satellite();
    expect(folderRoot(root)).toMatchObject({ dev: expect.stringMatching(/^\d+$/), ino: expect.stringMatching(/^\d+$/) });
    symlinkSync(base, join(base, "via"));
    expect(folderRoot(join(base, "via", "proj"))).toBeNull();
    expect(folderRoot(join(root, "notes.txt"))).toBeNull();
    expect(folderRoot(join(base, "missing"))).toBeNull();
  });

  it("the peer welcome names each folder without its root identity", () => {
    const { base, folder } = satellite();
    const outDir = join(base, "out");
    mkdirSync(outDir);
    writeFileSync(join(outDir, "version"), `${BUNDLE}\n`);
    const welcome = new Satellite({ dataDir: join(base, "data"), outDir, log: () => undefined })
      .welcome({ version: 1, primary: PRIMARY, folders: [folder] });
    expect(welcome?.folders).toEqual([{ id: "proj", label: "proj", path: folder.path }]);
    expect(PeerWelcome.safeParse(welcome).success).toBe(true);
    expect(welcome?.capabilities.contentRead).toBe(true);
  });
});

describe.runIf(process.platform === "linux")("R18 review: reads running at once on the satellite are bounded", () => {
  it("one read more than PEER_READS_RUNNING_MAX is refused (conflict) while they run; each one ended frees its place (10x)", async () => {
    const { host } = satellite();
    let parked: (() => void)[] = [];
    let arrived: () => void = () => undefined;
    const handler = contentReadHandler(host, {
      step: (at) => at === "root" ? new Promise<void>((resolve) => { parked.push(resolve); arrived(); }) : undefined,
    });
    const ask = () => handler(readCmd("notes.txt"), { primary: PRIMARY }) as Promise<PeerReadResult>;
    for (let round = 0; round < 10; round += 1) {
      const all = new Promise<void>((resolve) => { arrived = () => { if (parked.length === PEER_READS_RUNNING_MAX) resolve(); }; });
      const running = Array.from({ length: PEER_READS_RUNNING_MAX }, ask);
      await all;
      expect(await refusal(ask())).toMatchObject({ code: "conflict", message: expect.stringMatching(/too many reads/) });
      for (const release of parked.splice(0)) release();
      for (const answer of await Promise.all(running)) expect(text(answer)).toBe("hello satellite");
    }
    parked = [];
    // A refused read (a protected name) frees its place too.
    const noStep = contentReadHandler(host);
    for (let i = 0; i < PEER_READS_RUNNING_MAX + 4; i += 1) expect((await refusal(noStep(readCmd(".env"), { primary: PRIMARY }))).code).toBe("forbidden");
    expect(text(await (noStep(readCmd("notes.txt"), { primary: PRIMARY }) as Promise<PeerReadResult>))).toBe("hello satellite");
  });
});
