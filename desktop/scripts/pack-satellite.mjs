#!/usr/bin/env node
// Packs the satellite bundle (docs/remote-server-ssh.md "Setup and version match", step 3): the built
// out/{server,host,core,common-skills,builtin-plugins} without `.map` files and without `botling.terminal` (the same cuts
// as scripts/pack-headless.sh: the terminal plugin carries a native PTY build for the desktop, a satellite has no terminal
// pane). The pinned Node (src/server/satellites/node-pin.json) runs it on a Linux satellite; nothing in it needs Electron.
//   node scripts/pack-satellite.mjs [--build] DEST     (run `npm run build` first, or pass --build)
// DEST gets `satellite.tgz` and `version` = `<package version>+<sha256 of satellite.tgz>`; the installer checks the upload
// with `sha256sum -c` against that hash and writes the same `version` into the unpacked folder.
// The tar is written here, not by the system `tar`: entries sorted by path, owner 0:0 with no names, mtime 0, modes 0755 /
// 0644, no extended headers; the gzip header carries mtime 0 and OS "Unix". The same out/ gives the same bytes on every run,
// and one changed byte changes the hash. A link or a special file in a packed folder is refused (out/ holds none).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { writeFileAtomic } from "./lib/atomic-write.mjs";

/** The folders of out/ the satellite runs, in tar order. */
export const SATELLITE_PARTS = ["builtin-plugins", "common-skills", "core", "host", "server"];

/** Whether a path inside the bundle (with "/" separators, relative to out/) is left out. */
export function skipped(path) {
  const parts = path.split("/");
  return path.endsWith(".map") || parts.at(-1) === ".DS_Store" || (parts[0] === "builtin-plugins" && parts[1] === "botling.terminal");
}

/** Every entry of the bundle, sorted by path: folders end with "/". Throws on a link or a special file. */
export function satelliteEntries(outDir) {
  const entries = [];
  const walk = (rel) => {
    const stat = lstatSync(join(outDir, rel));
    if (stat.isDirectory()) {
      entries.push({ path: `${rel}/`, mode: 0o755 });
      for (const name of readdirSync(join(outDir, rel))) if (!skipped(`${rel}/${name}`)) walk(`${rel}/${name}`);
    } else if (stat.isFile()) {
      entries.push({ path: rel, mode: stat.mode & 0o111 ? 0o755 : 0o644 });
    } else {
      throw new Error(`pack-satellite: ${JSON.stringify(rel)} is not a regular file or folder`);
    }
  };
  for (const part of SATELLITE_PARTS) {
    let stat;
    try { stat = lstatSync(join(outDir, part)); } catch { throw new Error(`pack-satellite: out/${part} is missing: run npm run build first`); }
    if (!stat.isDirectory()) throw new Error(`pack-satellite: out/${part} is not a folder`);
    walk(part);
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const BLOCK = 512;

/** A ustar header: the name split into prefix (≤ 155 bytes) and name (≤ 100 bytes) at a "/". */
function header(path, mode, size, type) {
  const bytes = Buffer.from(path, "utf8");
  let name = bytes, prefix = Buffer.alloc(0);
  if (bytes.length > 100) {
    const cut = bytes.lastIndexOf(0x2f, Math.min(155, bytes.length - 2));
    if (cut <= 0 || bytes.length - cut - 1 > 100) throw new Error(`pack-satellite: path too long for a tar header: ${JSON.stringify(path)}`);
    prefix = bytes.subarray(0, cut); name = bytes.subarray(cut + 1);
  }
  const block = Buffer.alloc(BLOCK);
  const octal = (value, offset, width) => block.write(`${value.toString(8).padStart(width - 1, "0")}\0`, offset, width, "ascii");
  name.copy(block, 0);
  octal(mode, 100, 8);
  octal(0, 108, 8); // uid
  octal(0, 116, 8); // gid
  octal(size, 124, 12);
  octal(0, 136, 12); // mtime
  block.fill(0x20, 148, 156); // the checksum is summed with its own field as spaces
  block.write(type, 156, 1, "ascii");
  block.write("ustar\0" + "00", 257, 8, "ascii");
  prefix.copy(block, 345);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return block;
}

/** The uncompressed tar of the bundle. */
export function satelliteTar(outDir) {
  const chunks = [];
  for (const entry of satelliteEntries(outDir)) {
    if (entry.path.endsWith("/")) { chunks.push(header(entry.path, entry.mode, 0, "5")); continue; }
    const data = readFileSync(join(outDir, entry.path));
    chunks.push(header(entry.path, entry.mode, data.length, "0"), data);
    if (data.length % BLOCK) chunks.push(Buffer.alloc(BLOCK - (data.length % BLOCK)));
  }
  chunks.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(chunks);
}

/** gzip with the header made the same everywhere: mtime 0 (Node writes 0), no extra flags, OS byte 3 (Unix). */
export function gzipFixed(data) {
  const out = gzipSync(data, { level: 9 });
  out.writeUInt32LE(0, 4);
  out[8] = 2; // XFL: best compression, as level 9 says
  out[9] = 3;
  return out;
}

/** Packs out/ into dest/satellite.tgz and dest/version; returns what it wrote. */
export function packSatellite({ outDir, dest, packageVersion }) {
  const tgz = gzipFixed(satelliteTar(outDir));
  const sha256 = createHash("sha256").update(tgz).digest("hex");
  const version = `${packageVersion}+${sha256}`;
  mkdirSync(dest, { recursive: true });
  const file = join(dest, "satellite.tgz");
  writeFileAtomic(file, tgz);
  writeFileAtomic(join(dest, "version"), `${version}\n`);
  return { file, sha256, version, bytes: tgz.length };
}

function main(argv) {
  const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const build = argv.includes("--build");
  const rest = argv.filter((arg) => arg !== "--build");
  if (rest.length !== 1 || rest[0].startsWith("-")) {
    console.error("usage: node scripts/pack-satellite.mjs [--build] DEST");
    return 2;
  }
  if (build) execFileSync(process.execPath, ["build.mjs"], { cwd: desktop, stdio: "inherit" });
  const { version: packageVersion } = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
  const packed = packSatellite({ outDir: join(desktop, "out"), dest: resolve(rest[0]), packageVersion });
  console.log(`packed the satellite bundle into ${packed.file} (${(packed.bytes / 1048576).toFixed(1)} MB), version ${packed.version}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
