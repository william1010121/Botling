#!/usr/bin/env node
// Moves the pinned Node of the satellites (src/server/satellites/node-pin.json; docs/remote-server-ssh.md "Setup and
// version match", step 2) to another Node 24 release. A developer runs it; the app never does.
//   node scripts/bump-node-pin.mjs [--version v24.x.y] [--keyring PATH]
// With no --version it takes the newest v24 in https://nodejs.org/dist/index.json. It fetches that release's clear-signed
// SHASUMS256.txt.asc from nodejs.org, checks the signature with `gpgv` against the keyring of the active releasers in
// nodejs/release-keys (fetched from GitHub, a second origin, unless --keyring names a local pubring.kbx), and takes the two
// Linux hashes from the text gpgv says was signed, never from the unchecked file. Any failure leaves the pin file as it was.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./lib/atomic-write.mjs";

export const NODE_MAJOR = 24;
/** The two satellite targets, in pin order (Linux only: docs/remote-server-ssh.md, decision 1). */
export const PIN_TARGETS = ["linux-arm64", "linux-x64"];
export const DIST = "https://nodejs.org/dist";
/** Only the active releasers' keys: a retired releaser's key does not sign a new release (nodejs/release-keys README). */
export const RELEASE_KEYRING = "https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx";
const VERSION = /^v(\d+)\.\d+\.\d+$/;

/** Refuses anything but an exact Node 24 version such as "v24.24.0". */
export function checkVersion(version) {
  const match = VERSION.exec(String(version));
  if (!match || Number(match[1]) !== NODE_MAJOR) throw new Error(`bump-node-pin: ${JSON.stringify(version)} is not an exact Node ${NODE_MAJOR} version (v${NODE_MAJOR}.x.y)`);
  return version;
}

/** The newest v24 release in nodejs.org's index.json (newest first) that ships both Linux targets. */
export function newestVersion(index) {
  const release = index.find((entry) => VERSION.exec(entry.version)?.[1] === String(NODE_MAJOR) && PIN_TARGETS.every((target) => entry.files?.includes(target)));
  if (!release) throw new Error(`bump-node-pin: no Node ${NODE_MAJOR} release with ${PIN_TARGETS.join(" and ")} in index.json`);
  return release.version;
}

/** The pin from the signed SHASUMS256.txt text: exactly one `.tar.xz` line per target, or it throws. */
export function pinFromShasums(text, version) {
  checkVersion(version);
  const targets = {};
  for (const target of PIN_TARGETS) {
    const file = `node-${version}-${target}.tar.xz`;
    const hits = text.split("\n").map((line) => /^([0-9a-f]{64}) {2}(\S+)$/.exec(line.trim())).filter((hit) => hit?.[2] === file);
    if (hits.length !== 1) throw new Error(`bump-node-pin: the signed SHASUMS256.txt has ${hits.length} lines for ${file}, expected 1`);
    targets[target] = { file, sha256: hits[0][1] };
  }
  return { version, targets };
}

/**
 * Runs `gpgv` on the clear-signed file. Returns the text it says was signed and the fingerprint of the key that signed it;
 * throws unless gpgv exits 0 and reports exactly one GOODSIG and one VALIDSIG (a file with no or two signatures is refused,
 * and so is a signature by an expired or revoked key: gpgv reports EXPKEYSIG / REVKEYSIG there instead of GOODSIG).
 */
export function gpgvSigned(ascFile, keyringFile, dir) {
  const signed = join(dir, "SHASUMS256.signed.txt");
  const run = spawnSync("gpgv", ["--status-fd", "1", "--keyring", resolve(keyringFile), "--output", signed, ascFile], { encoding: "utf8" });
  const status = String(run.stdout ?? "");
  const valid = [...status.matchAll(/^\[GNUPG:\] VALIDSIG ([0-9A-F]{40}) /gm)];
  const good = status.match(/^\[GNUPG:\] GOODSIG /gm)?.length ?? 0;
  if (run.error || run.status !== 0 || valid.length !== 1 || good !== 1) {
    const detail = run.error ? run.error.message : String(run.stderr ?? "").trim().split("\n").at(-1) || `${valid.length} valid, ${good} good signatures`;
    throw new Error(`bump-node-pin: gpgv refused SHASUMS256.txt.asc (${detail})`);
  }
  return { text: readFileSync(signed, "utf8"), key: valid[0][1] };
}

async function download(fetchImpl, url) {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`bump-node-pin: ${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Checks and writes a new pin. `fetch` and `verify` are the network and `gpgv` (tests pass fakes). Returns the pin
 * written. The pin file is written in one rename, and only after the signature and both hashes checked.
 */
export async function bumpNodePin({ pinFile, version, keyring, fetch: fetchImpl = globalThis.fetch, verify = gpgvSigned }) {
  const wanted = version ? checkVersion(version) : newestVersion(JSON.parse((await download(fetchImpl, `${DIST}/index.json`)).toString("utf8")));
  const dir = mkdtempSync(join(tmpdir(), "node-pin-"));
  try {
    const asc = join(dir, "SHASUMS256.txt.asc");
    writeFileSync(asc, await download(fetchImpl, `${DIST}/${wanted}/SHASUMS256.txt.asc`));
    let keyringFile = keyring;
    if (!keyringFile) { keyringFile = join(dir, "pubring.kbx"); writeFileSync(keyringFile, await download(fetchImpl, RELEASE_KEYRING)); }
    const { text, key } = verify(asc, keyringFile, dir);
    const keyringSha = createHash("sha256").update(readFileSync(keyringFile)).digest("hex");
    const { targets } = pinFromShasums(text, wanted);
    const source = keyring ? "local keyring" : "nodejs/release-keys gpg-only-active-keys/pubring.kbx";
    const pin = { version: wanted, checked: `gpgv SHASUMS256.txt.asc: signed by ${key}, ${source} sha256 ${keyringSha}`, targets };
    writeFileAtomic(pinFile, `${JSON.stringify(pin, null, 2)}\n`);
    return pin;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--version" && argv[i + 1]) options.version = argv[++i];
    else if (argv[i] === "--keyring" && argv[i + 1]) options.keyring = argv[++i];
    else { console.error("usage: node scripts/bump-node-pin.mjs [--version v24.x.y] [--keyring PATH]"); return 2; }
  }
  const pin = await bumpNodePin({ pinFile: join(desktop, "src/server/satellites/node-pin.json"), ...options });
  console.log(`pinned Node ${pin.version}: ${PIN_TARGETS.map((target) => `${target} ${pin.targets[target].sha256}`).join(", ")}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
