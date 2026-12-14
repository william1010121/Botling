// The satellite bundle packer (scripts/pack-satellite.mjs) and the pinned Node of the satellites
// (src/server/satellites/node-pin.json, moved by scripts/bump-node-pin.mjs). docs/remote-server-ssh.md "Setup and version match".
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { bumpNodePin, checkVersion, gpgvSigned, newestVersion, pinFromShasums, PIN_TARGETS } from "../../scripts/bump-node-pin.mjs";
import { packSatellite, satelliteEntries, SATELLITE_PARTS } from "../../scripts/pack-satellite.mjs";
import pin from "../../src/server/satellites/node-pin.json";
import { tempDir } from "../helpers";

const desktop = join(__dirname, "../..");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const dirs: string[] = [];
const scratch = (name: string) => { const dir = tempDir(name); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Every file under a folder, relative with "/" separators, sorted. */
function files(root: string, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(root, path) : [relative(root, path).split(sep).join("/")];
  }).sort();
}

const LONG = `server/${"深".repeat(20)}/${"n".repeat(60)}/${"x".repeat(70)}.cjs`; // over the 100 bytes of a plain tar name

/** A small out/ with every packed part, the cuts, a CJK name, a long path and an executable file. */
function fakeOut(): string {
  const out = scratch("sat-out");
  const put = (path: string, body: string) => { mkdirSync(join(out, path, ".."), { recursive: true }); writeFileSync(join(out, path), body); };
  put("server/main.cjs", "console.log('botlingd')\n");
  put("server/main.cjs.map", "{}");
  put("host/host.mjs", "export {}\n");
  put("core/main.cjs", "core\n");
  put("common-skills/chart/SKILL.md", "# 圖表\n");
  put("builtin-plugins/botling.board/package.json", "{}\n");
  put("builtin-plugins/botling.terminal/package.json", "{}\n");
  put("builtin-plugins/botling.terminal/node_modules/node-pty/pty.node", "native");
  put("builtin-plugins/botling.board/.DS_Store", "finder");
  put("host/bin/helper", "#!/bin/sh\n");
  chmodSync(join(out, "host/bin/helper"), 0o755);
  put(LONG, "long\n");
  put("main-v3/main.cjs", "not packed\n");
  return out;
}

describe("pack-satellite", () => {
  it("two packs of the same out/ give the same bytes; version is <package version>+<sha256 of satellite.tgz>", () => {
    const out = fakeOut();
    const one = packSatellite({ outDir: out, dest: scratch("sat-a"), packageVersion: "4.0.0" });
    const two = packSatellite({ outDir: out, dest: scratch("sat-b"), packageVersion: "4.0.0" });
    expect(readFileSync(one.file).equals(readFileSync(two.file))).toBe(true);
    expect(one.sha256).toBe(sha(readFileSync(one.file)));
    expect(one.version).toBe(`4.0.0+${one.sha256}`);
    expect(readFileSync(join(one.file, "../version"), "utf8")).toBe(`${one.version}\n`);
    expect(one.version).toMatch(/^4\.0\.0\+[0-9a-f]{64}$/);
  });

  it("mtimes and the order files were written in do not move the hash; one changed byte or mode does", () => {
    const out = fakeOut();
    const base = packSatellite({ outDir: out, dest: scratch("sat-a"), packageVersion: "4.0.0" }).sha256;
    utimesSync(join(out, "server/main.cjs"), new Date(1_000_000), new Date(1_000_000));
    rmSync(join(out, "core/main.cjs")); writeFileSync(join(out, "core/main.cjs"), "core\n");
    expect(packSatellite({ outDir: out, dest: scratch("sat-b"), packageVersion: "4.0.0" }).sha256).toBe(base);
    writeFileSync(join(out, "server/main.cjs"), "console.log('botlingD')\n");
    const changed = packSatellite({ outDir: out, dest: scratch("sat-c"), packageVersion: "4.0.0" }).sha256;
    expect(changed).not.toBe(base);
    chmodSync(join(out, "server/main.cjs"), 0o755);
    expect(packSatellite({ outDir: out, dest: scratch("sat-d"), packageVersion: "4.0.0" }).sha256).not.toBe(changed);
  });

  it("the gzip header carries mtime 0 and OS Unix, and system tar unpacks exactly the packed parts without .map, .DS_Store or botling.terminal", () => {
    const out = fakeOut();
    const packed = packSatellite({ outDir: out, dest: scratch("sat-a"), packageVersion: "4.0.0" });
    const tgz = readFileSync(packed.file);
    expect([...tgz.subarray(0, 4)]).toEqual([0x1f, 0x8b, 8, 0]);
    expect(tgz.readUInt32LE(4)).toBe(0);
    expect(tgz[9]).toBe(3);
    const into = scratch("sat-x");
    execFileSync("tar", ["-xzf", packed.file, "-C", into]);
    expect(files(into)).toEqual([
      "builtin-plugins/botling.board/package.json",
      "common-skills/chart/SKILL.md",
      "core/main.cjs",
      "host/bin/helper",
      "host/host.mjs",
      LONG,
      "server/main.cjs",
    ].sort());
    expect(readFileSync(join(into, LONG), "utf8")).toBe("long\n");
    expect(readFileSync(join(into, "common-skills/chart/SKILL.md"), "utf8")).toBe("# 圖表\n");
    const modes = new Map(satelliteEntries(out).map((entry) => [entry.path, entry.mode]));
    expect(modes.get("host/bin/helper")).toBe(0o755);
    expect(modes.get("server/main.cjs")).toBe(0o644);
    expect(modes.get("server/")).toBe(0o755);
  });

  it("refuses a missing part, a link and a path too long for a tar header, and writes nothing", () => {
    const out = fakeOut();
    rmSync(join(out, "common-skills"), { recursive: true });
    const dest = scratch("sat-a");
    expect(() => packSatellite({ outDir: out, dest, packageVersion: "4.0.0" })).toThrow(/out\/common-skills is missing: run npm run build first/);
    mkdirSync(join(out, "common-skills"));
    symlinkSync(join(out, "server/main.cjs"), join(out, "server/link.cjs"));
    expect(() => packSatellite({ outDir: out, dest, packageVersion: "4.0.0" })).toThrow(/is not a regular file or folder/);
    rmSync(join(out, "server/link.cjs"));
    writeFileSync(join(out, "server", "y".repeat(120)), "");
    expect(() => packSatellite({ outDir: out, dest, packageVersion: "4.0.0" })).toThrow(/path too long for a tar header/);
    expect(readdirSync(dest)).toEqual([]);
  });

  it("refuses a packed part that is a file or a link to a folder, not a folder", () => {
    const out = fakeOut();
    rmSync(join(out, "core"), { recursive: true });
    writeFileSync(join(out, "core"), "a file\n");
    expect(() => satelliteEntries(out)).toThrow(/out\/core is not a folder/);
    rmSync(join(out, "core"));
    const elsewhere = scratch("sat-elsewhere");
    writeFileSync(join(elsewhere, "main.cjs"), "outside\n");
    symlinkSync(elsewhere, join(out, "core"));
    expect(() => satelliteEntries(out)).toThrow(/out\/core is not a folder/);
  });

  // readdir already comes back strcmp-sorted per folder (libuv's scandir), so only the whole-path sort puts the file
  // "zz-a.cjs" before the folder "zz/" ("-" < "/"); a walk in folder order would not.
  it("lists entries sorted by their whole path, each folder before what it holds", () => {
    const out = fakeOut();
    for (let i = 19; i >= 0; i--) writeFileSync(join(out, "server", `f${String(i).padStart(2, "0")}.cjs`), `${i}\n`);
    mkdirSync(join(out, "server", "zz")); writeFileSync(join(out, "server", "zz", "a.cjs"), "a\n");
    writeFileSync(join(out, "server", "zz-a.cjs"), "a\n");
    const listed = satelliteEntries(out).map((entry) => entry.path);
    expect(listed).toEqual([...listed].sort());
    expect(listed.indexOf("server/zz/")).toBeLessThan(listed.indexOf("server/zz/a.cjs"));
    const at = listed.indexOf("server/zz-a.cjs");
    expect(listed.slice(at, at + 3)).toEqual(["server/zz-a.cjs", "server/zz/", "server/zz/a.cjs"]);
  });

  it("packs the real build: every part of out/ is there, server/main.cjs included, no .map, no terminal plugin", () => {
    for (const part of SATELLITE_PARTS) expect(existsSync(join(desktop, "out", part)), `out/${part}`).toBe(true);
    const packed = packSatellite({ outDir: join(desktop, "out"), dest: scratch("sat-real"), packageVersion: "4.0.0" });
    const tar = gunzipSync(readFileSync(packed.file));
    const listed = satelliteEntries(join(desktop, "out")).map((entry) => entry.path);
    expect(listed).toContain("server/main.cjs");
    expect(listed).toContain("host/host.mjs");
    expect(listed.filter((path) => path.endsWith(".map") || path.startsWith("builtin-plugins/botling.terminal/"))).toEqual([]);
    expect(tar.length % 512).toBe(0);
    expect(packed.bytes).toBeLessThan(20 * 1024 * 1024);
  });
});

describe("node pin", () => {
  it("pins one exact Node 24 version for exactly the two Linux targets, each a .tar.xz with a SHA-256", () => {
    expect(pin.version).toMatch(/^v24\.\d+\.\d+$/);
    expect(Object.keys(pin.targets).sort()).toEqual(["linux-arm64", "linux-x64"]);
    expect([...PIN_TARGETS].sort()).toEqual(["linux-arm64", "linux-x64"]);
    for (const [target, entry] of Object.entries(pin.targets)) {
      expect(entry.file).toBe(`node-${pin.version}-${target}.tar.xz`);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(pin.checked).toMatch(/^gpgv SHASUMS256\.txt\.asc: signed by [0-9A-F]{40}, nodejs\/release-keys gpg-only-active-keys\/pubring\.kbx sha256 [0-9a-f]{64}$/);
  });

  it("takes only exact v24 versions, and the newest v24 release that ships both Linux targets", () => {
    expect(checkVersion("v24.24.0")).toBe("v24.24.0");
    for (const bad of ["v25.0.0", "v24.1", "24.1.0", "v24.1.0-rc.1", "v2.4.0", ""]) expect(() => checkVersion(bad)).toThrow(/not an exact Node 24/);
    const index = [
      { version: "v26.1.0", files: ["linux-x64", "linux-arm64"] },
      { version: "v24.9.0", files: ["linux-x64"] },
      { version: "v24.8.0", files: ["linux-arm64", "linux-x64", "osx-arm64-tar"] },
      { version: "v24.7.0", files: ["linux-arm64", "linux-x64"] },
    ];
    expect(newestVersion(index)).toBe("v24.8.0");
    expect(() => newestVersion(index.slice(0, 2))).toThrow(/no Node 24 release/);
  });

  const line = (hash: string, file: string) => `${hash}  ${file}`;
  const A = "a".repeat(64), B = "b".repeat(64), C = "c".repeat(64);
  const shasums = (version: string) => [
    line(C, `node-${version}-linux-x64.tar.gz`),
    line(A, `node-${version}-linux-arm64.tar.xz`),
    line(B, `node-${version}-linux-x64.tar.xz`),
    line(C, `node-${version}-darwin-arm64.tar.xz`),
  ].join("\n");

  it("reads exactly one .tar.xz line per Linux target from the signed text; a missing or doubled line is refused", () => {
    expect(pinFromShasums(shasums("v24.3.0"), "v24.3.0").targets).toEqual({
      "linux-arm64": { file: "node-v24.3.0-linux-arm64.tar.xz", sha256: A },
      "linux-x64": { file: "node-v24.3.0-linux-x64.tar.xz", sha256: B },
    });
    expect(() => pinFromShasums(shasums("v24.3.0").replace(/.*linux-arm64.*\n/, ""), "v24.3.0")).toThrow(/0 lines for node-v24\.3\.0-linux-arm64\.tar\.xz/);
    expect(() => pinFromShasums(`${shasums("v24.3.0")}\n${line(C, "node-v24.3.0-linux-x64.tar.xz")}`, "v24.3.0")).toThrow(/2 lines/);
    expect(() => pinFromShasums(shasums("v24.2.0"), "v24.3.0")).toThrow(/0 lines/);
    const arm = /^.*linux-arm64\.tar\.xz$/m;
    expect(() => pinFromShasums(shasums("v24.3.0").replace(arm, line(`0${A}`, "node-v24.3.0-linux-arm64.tar.xz")), "v24.3.0")).toThrow(/0 lines/);
    expect(() => pinFromShasums(shasums("v24.3.0").replace(arm, `x ${line(A, "node-v24.3.0-linux-arm64.tar.xz")}`), "v24.3.0")).toThrow(/0 lines/);
  });

  /** A fetch that serves nodejs.org and the keyring from memory and records the URLs. */
  function fakeFetch(bodies: Record<string, string>, seen: string[]) {
    return async (url: string) => {
      seen.push(url);
      const ok = Object.hasOwn(bodies, url);
      return { ok, status: ok ? 200 : 404, arrayBuffer: async () => new TextEncoder().encode(ok ? bodies[url] : "").buffer as ArrayBuffer };
    };
  }

  it("writes the hashes gpgv says were signed, from the release-keys keyring, in one write", async () => {
    const pinFile = join(scratch("pin"), "node-pin.json");
    const seen: string[] = [];
    const fetch = fakeFetch({
      "https://nodejs.org/dist/index.json": JSON.stringify([{ version: "v24.3.0", files: ["linux-arm64", "linux-x64"] }]),
      "https://nodejs.org/dist/v24.3.0/SHASUMS256.txt.asc": shasums("v24.3.0").replaceAll("a", "f"), // not what was signed
      "https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx": "keyring",
    }, seen);
    const verified: string[] = [];
    const written = await bumpNodePin({ pinFile, fetch, verify: (asc, keyring) => { verified.push(readFileSync(keyring, "utf8")); expect(existsSync(asc)).toBe(true); return { text: shasums("v24.3.0"), key: "F".repeat(40) }; } });
    expect(verified).toEqual(["keyring"]);
    expect(seen).toEqual(["https://nodejs.org/dist/index.json", "https://nodejs.org/dist/v24.3.0/SHASUMS256.txt.asc", "https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx"]);
    expect(JSON.parse(readFileSync(pinFile, "utf8"))).toEqual(written);
    expect(written.targets["linux-arm64"].sha256).toBe(A);
    expect(written.checked).toBe(`gpgv SHASUMS256.txt.asc: signed by ${"F".repeat(40)}, nodejs/release-keys gpg-only-active-keys/pubring.kbx sha256 ${sha("keyring")}`);
  });

  it("leaves the pin file as it was when gpgv refuses, a download fails or the version is not 24", async () => {
    const pinFile = join(scratch("pin"), "node-pin.json");
    writeFileSync(pinFile, "old\n");
    const fetch = fakeFetch({ "https://nodejs.org/dist/v24.3.0/SHASUMS256.txt.asc": shasums("v24.3.0"), "https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx": "k" }, []);
    await expect(bumpNodePin({ pinFile, version: "v24.3.0", fetch, verify: () => { throw new Error("bump-node-pin: gpgv refused SHASUMS256.txt.asc (BAD signature)"); } })).rejects.toThrow(/BAD signature/);
    await expect(bumpNodePin({ pinFile, version: "v24.4.0", fetch, verify: () => ({ text: shasums("v24.4.0"), key: "F".repeat(40) }) })).rejects.toThrow(/answered 404/);
    await expect(bumpNodePin({ pinFile, version: "v25.0.0", fetch })).rejects.toThrow(/not an exact Node 24/);
    expect(readFileSync(pinFile, "utf8")).toBe("old\n");
    expect(readdirSync(join(pinFile, ".."))).toEqual(["node-pin.json"]);
  });

  it("with --keyring uses that keyring, fetches none, and says so in the pin", async () => {
    const pinFile = join(scratch("pin"), "node-pin.json");
    const keyring = join(scratch("ring"), "pubring.kbx");
    writeFileSync(keyring, "local ring");
    const seen: string[] = [];
    const fetch = fakeFetch({ "https://nodejs.org/dist/v24.3.0/SHASUMS256.txt.asc": shasums("v24.3.0") }, seen);
    const used: string[] = [];
    const written = await bumpNodePin({ pinFile, version: "v24.3.0", keyring, fetch, verify: (_asc, ring) => { used.push(ring); return { text: shasums("v24.3.0"), key: "F".repeat(40) }; } });
    expect(used).toEqual([keyring]);
    expect(seen).toEqual(["https://nodejs.org/dist/v24.3.0/SHASUMS256.txt.asc"]);
    expect(written.checked).toBe(`gpgv SHASUMS256.txt.asc: signed by ${"F".repeat(40)}, local keyring sha256 ${sha("local ring")}`);
  });

  describe("gpgvSigned with a fake gpgv on PATH", () => {
    const path = process.env.PATH;
    afterEach(() => { process.env.PATH = path; delete process.env.FAKE_GPGV; delete process.env.FAKE_GPGV_ARGS; });
    const KEY = "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356";
    function fake() {
      const bin = scratch("gpgv-bin");
      writeFileSync(join(bin, "gpgv"), [
        "#!/bin/sh",
        "[ -n \"$FAKE_GPGV_ARGS\" ] && printf '%s\\n' \"$@\" > \"$FAKE_GPGV_ARGS\"",
        "out=''; while [ $# -gt 0 ]; do [ \"$1\" = --output ] && { out=$2; shift; }; shift; done",
        "printf 'signed text\\n' > \"$out\"",
        "case \"$FAKE_GPGV\" in",
        `  good) echo '[GNUPG:] GOODSIG 20B1A390B168D356 x'; echo '[GNUPG:] VALIDSIG ${KEY} 2026-12-09 0' ;;`,
        `  two) echo '[GNUPG:] GOODSIG 20B1A390B168D356 x'; echo '[GNUPG:] VALIDSIG ${KEY} 2026-12-09 0'; echo '[GNUPG:] VALIDSIG ${KEY} 2026-12-09 0' ;;`,
        "  none) echo '[GNUPG:] NEWSIG' ;;",
        `  exit1) echo '[GNUPG:] GOODSIG 20B1A390B168D356 x'; echo '[GNUPG:] VALIDSIG ${KEY} 2026-12-09 0'; exit 1 ;;`,
        `  revoked) echo '[GNUPG:] REVKEYSIG 20B1A390B168D356 x'; echo '[GNUPG:] VALIDSIG ${KEY} 2026-12-09 0' ;;`,
        `  expired) echo '[GNUPG:] EXPKEYSIG 20B1A390B168D356 x'; echo '[GNUPG:] VALIDSIG ${KEY} 2026-12-09 0' ;;`,
        "  bad) echo 'gpgv: BAD signature from x' >&2; exit 1 ;;",
        "esac",
      ].join("\n"), { mode: 0o755 });
      process.env.PATH = `${bin}:${path}`;
      return scratch("gpgv-work");
    }

    it("returns the signed text and the key only on exit 0 with exactly one GOODSIG and one VALIDSIG", () => {
      const dir = fake();
      process.env.FAKE_GPGV = "good";
      process.env.FAKE_GPGV_ARGS = join(dir, "argv");
      expect(gpgvSigned("x.asc", "k.kbx", dir)).toEqual({ text: "signed text\n", key: KEY });
      // the status lines on stdout, only the given keyring (never gpgv's default trustedkeys), the signed text to a file
      expect(readFileSync(join(dir, "argv"), "utf8").trimEnd().split("\n")).toEqual(["--status-fd", "1", "--keyring", resolve("k.kbx"), "--output", join(dir, "SHASUMS256.signed.txt"), "x.asc"]);
      delete process.env.FAKE_GPGV_ARGS;
      process.env.FAKE_GPGV = "bad";
      expect(() => gpgvSigned("x.asc", "k.kbx", dir)).toThrow(/gpgv refused SHASUMS256\.txt\.asc \(gpgv: BAD signature from x\)/);
      process.env.FAKE_GPGV = "none";
      expect(() => gpgvSigned("x.asc", "k.kbx", dir)).toThrow(/0 valid, 0 good signatures/);
      process.env.FAKE_GPGV = "two";
      expect(() => gpgvSigned("x.asc", "k.kbx", dir)).toThrow(/2 valid, 1 good signatures/);
      // a VALIDSIG with a failed exit (one good and one bad signature), and a valid signature by a revoked or expired key
      process.env.FAKE_GPGV = "exit1";
      expect(() => gpgvSigned("x.asc", "k.kbx", dir)).toThrow(/gpgv refused/);
      process.env.FAKE_GPGV = "revoked";
      expect(() => gpgvSigned("x.asc", "k.kbx", dir)).toThrow(/1 valid, 0 good signatures/);
      process.env.FAKE_GPGV = "expired";
      expect(() => gpgvSigned("x.asc", "k.kbx", dir)).toThrow(/1 valid, 0 good signatures/);
    });

    it("refuses when gpgv is not installed", () => {
      const dir = scratch("gpgv-work");
      process.env.PATH = scratch("empty-bin");
      expect(() => gpgvSigned("x.asc", "k.kbx", dir)).toThrow(/gpgv refused/);
    });
  });
});
