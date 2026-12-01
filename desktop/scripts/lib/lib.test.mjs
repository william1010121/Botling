// `node --test scripts/lib/lib.test.mjs`: the build helpers written once (card B5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.mjs";
import { folderHash } from "./folder-hash.mjs";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const scratch = () => mkdtempSync(join(tmpdir(), "lib-test-"));

/** A tree with a name that holds a space, a nested folder, an empty file, and a link to a file (read through, as the catalog does). */
function fixture(root) {
  mkdirSync(join(root, "dir", "sub"), { recursive: true });
  writeFileSync(join(root, "a b.txt"), "alpha");
  writeFileSync(join(root, "dir", "sub", "c.txt"), "gamma");
  writeFileSync(join(root, "empty"), "");
  symlinkSync(join(root, "a b.txt"), join(root, "link"));
}

test("folderHash: sorted '<path>\\0<sha256 of the file>\\n' lines, hashed again; a link counts as the file it points to", () => {
  const root = scratch();
  try {
    fixture(root);
    const lines = [["a b.txt", "alpha"], ["dir/sub/c.txt", "gamma"], ["empty", ""], ["link", "alpha"]];
    assert.equal(folderHash(root), sha(lines.map(([path, body]) => `${path}\0${sha(body)}\n`).join("")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("folderHash: a changed byte or a renamed file moves it; the order files were made in does not", () => {
  const one = scratch(), two = scratch();
  try {
    writeFileSync(join(one, "x"), "1"); writeFileSync(join(one, "y"), "2");
    writeFileSync(join(two, "y"), "2"); writeFileSync(join(two, "x"), "1");
    assert.equal(folderHash(one), folderHash(two));
    writeFileSync(join(two, "x"), "3");
    assert.notEqual(folderHash(one), folderHash(two));
    writeFileSync(join(two, "x"), "1");
    writeFileSync(join(two, "z"), "");
    assert.notEqual(folderHash(one), folderHash(two));
  } finally { rmSync(one, { recursive: true, force: true }); rmSync(two, { recursive: true, force: true }); }
});

test("folderHash: an empty folder hashes the empty list", () => {
  const root = scratch();
  try { assert.equal(folderHash(root), sha("")); } finally { rmSync(root, { recursive: true, force: true }); }
});

test("writeFileAtomic: the file has the bytes, an old one is replaced, and no temporary file stays", () => {
  const root = scratch();
  try {
    const file = join(root, "out.txt");
    writeFileAtomic(file, "one");
    writeFileAtomic(file, Buffer.from("two"));
    assert.equal(readFileSync(file, "utf8"), "two");
    assert.deepEqual(readdirSync(root), ["out.txt"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("writeFileAtomic: the options reach the write (mode)", () => {
  const root = scratch();
  try {
    const file = join(root, "secret.json");
    writeFileAtomic(file, "{}", { mode: 0o600 });
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("writeFileAtomic: a failed write keeps what was there and leaves no temporary file", () => {
  const root = scratch();
  try {
    const target = join(root, "target");
    mkdirSync(target);
    writeFileSync(join(target, "keep"), "kept");
    assert.throws(() => writeFileAtomic(target, "new"));
    assert.equal(readFileSync(join(target, "keep"), "utf8"), "kept");
    assert.equal(existsSync(`${target}.${process.pid}.tmp`), false);
    assert.throws(() => writeFileAtomic(join(root, "missing", "file"), "x"));
    assert.deepEqual(readdirSync(root), ["target"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
