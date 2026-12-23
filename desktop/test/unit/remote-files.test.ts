// `file.read` (src/remote/files.ts, docs/remote-v1.md "Files a bot linked") on real files: only a file a shown line of a
// bot in scope links, in the bot's own words; the path is the line's, never the device's, and the file it really leads to
// is a regular one, off the protected list, of an allowed type by name and by its first bytes, at most the size cap. A
// file changed or a device revoked between or during pieces gets nothing more; one read per device at a time.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { fileLinks, linkHash } from "../../src/remote/file-links";
import { sniff } from "../../src/remote/files";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { fitsOneFrame, MAX_FILE_BYTES, MAX_FILE_CHUNK, type FilePiece } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, gate, line } from "../remote-fakes";

const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(300_000, 7)]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const url = (path: string) => pathToFileURL(path).href;
const link = (path: string) => `[file](${url(path)})`;

function setup(scope: DeviceScope = { bots: "*", project: null }, beforeFileRead?: () => void | Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "remote-files-")));
  const data = join(root, "data"), work = join(root, "work");
  for (const dir of [data, work, join(data, "imported"), join(work, ".ssh")]) mkdirSync(dir);
  const devices = new DeviceStore(mkdtempSync(join(tmpdir(), "remote-files-dev-")));
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta")];
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(root), daemon, serverData: data, beforeFileRead });
  const file = (name: string, bytes: Buffer | string = PDF) => { const path = join(work, name); writeFileSync(path, bytes); return path; };
  /** Puts a bot's line with this text in B1's chat. */
  const say = (text: string, id = "m1", role: "bot" | "user" | "relay" = "bot") => daemon.chats.set("B1", [...(daemon.chats.get("B1") ?? []).filter((item) => item.id !== id), line(id, text, { role })]);
  const read = (path: string, over: Record<string, unknown> = {}) => gateway.call(device.id, "file.read", { botId: "B1", messageId: "m1", link: linkHash(url(path)), offset: 0, length: MAX_FILE_CHUNK, ...over });
  /** Links the path and asks for it. */
  const linked = async (path: string) => { say(link(path), `l-${linkHash(url(path))}`); return read(path, { messageId: `l-${linkHash(url(path))}` }); };
  return { root, data, work, devices, device, daemon, gateway, file, say, read, linked };
}

const piece = (answer: CallResult): FilePiece => {
  expect(answer).toMatchObject({ ok: true });
  return (answer as { result: FilePiece }).result;
};
const code = (answer: CallResult) => answer.ok ? "ok" : answer.error.code;

describe("file.read", () => {
  it("gives a linked file in pieces that join to it, each within one frame", async () => {
    const { file, say, read } = setup();
    const path = file("報告 (final).pdf");
    say(`Done: [the report](<${url(path)}>)`);
    const stat = piece(await read(path, { length: 0 }));
    expect(stat).toMatchObject({ kind: "pdf", type: "application/pdf", size: PDF.length, name: "報告 (final).pdf", data: "" });
    const parts: Buffer[] = [];
    for (let at = 0; at < stat.size;) {
      const next = piece(await read(path, { offset: at, ...(at ? { version: stat.version } : {}) }));
      expect(fitsOneFrame(next)).toBe(true);
      parts.push(Buffer.from(next.data, "base64"));
      at += parts.at(-1)!.length;
    }
    expect(parts.length).toBe(3);
    expect(Buffer.concat(parts).equals(PDF)).toBe(true);
  });

  it("gives only what a shown line of the bot's own words links", async () => {
    const { file, say, read, daemon, gateway, device } = setup();
    const path = file("a.pdf"), other = file("b.pdf");
    say(link(path));
    expect(code(await read(other))).toBe("not_found");
    for (const role of ["user", "relay"] as const) {
      say(link(other), "u1", role);
      expect(code(await read(other, { messageId: "u1" }))).toBe("not_found");
    }
    say(`\`\`\`\n${link(other)}\n\`\`\`\nand \`${link(other)}\``, "c1");
    expect(code(await read(other, { messageId: "c1" }))).toBe("not_found");
    expect(code(await read(path, { botId: "B2" }))).toBe("not_found");
    // Further back than a read shows.
    daemon.chats.set("B1", [line("old", link(other)), ...Array.from({ length: 80 }, (_, i) => line(`n${i}`, "words"))]);
    expect(code(await read(other, { messageId: "old" }))).toBe("not_found");
    // Never a path from the device, nor a piece without the file it belongs to.
    expect(code(await gateway.call(device.id, "file.read", { botId: "B1", messageId: "m1", path, link: linkHash(url(path)), offset: 0, length: 1 }))).toBe("bad_request");
    say(link(path));
    expect(code(await read(path, { offset: 1 }))).toBe("bad_request");
    expect(code(await read(path, { length: MAX_FILE_CHUNK + 1 }))).toBe("bad_request");
  });

  it("reads an older line's file only when told the line after it, in scope only", async () => {
    const { file, daemon, read } = setup();
    const path = file("old.pdf");
    daemon.chats.set("B1", [line("old", link(path)), ...Array.from({ length: 80 }, (_, i) => line(`n${i}`, "words"))]);
    expect(code(await read(path, { messageId: "old" }))).toBe("not_found");
    expect(code(await read(path, { messageId: "old", length: 0, before: "n0" }))).toBe("ok");
    const other = setup({ bots: ["B2"], project: null });
    other.daemon.chats.set("B1", daemon.chats.get("B1")!);
    expect(code(await other.read(path, { messageId: "old", length: 0, before: "n0" }))).toBe("not_found");
    expect(other.daemon.olderReads).toEqual([]);
    // Only the bot's own words give a file, further back too.
    daemon.chats.set("B1", [line("mine", link(path), { role: "user" }), ...Array.from({ length: 80 }, (_, i) => line(`n${i}`, "words"))]);
    expect(code(await read(path, { messageId: "mine", length: 0, before: "n0" }))).toBe("not_found");
  });

  it("refuses a bot out of the device's scope", async () => {
    const { file, say, read } = setup({ bots: ["B2"], project: null });
    const path = file("a.pdf");
    say(link(path));
    expect(code(await read(path))).toBe("not_found");
  });

  it("refuses what a link really leads to when the desktop would not serve it", async () => {
    const { work, data, file, linked } = setup();
    mkdirSync(join(work, "folder.pdf"));
    expect(code(await linked(join(work, "folder.pdf")))).toBe("forbidden");
    const secret = file("secret.txt", PDF);
    symlinkSync(secret, join(work, "as-text.pdf"));
    expect(code(await linked(join(work, "as-text.pdf")))).toBe("forbidden");
    const key = join(work, ".ssh", "key.pdf");
    writeFileSync(key, PDF);
    symlinkSync(key, join(work, "as-key.pdf"));
    expect(code(await linked(join(work, "as-key.pdf")))).toBe("forbidden");
    expect(code(await linked(key))).toBe("forbidden");
    writeFileSync(join(data, "server.pdf"), PDF);
    symlinkSync(join(data, "server.pdf"), join(work, "as-data.pdf"));
    expect(code(await linked(join(work, "as-data.pdf")))).toBe("forbidden");
    expect(code(await linked(`${work}/../data/server.pdf`))).toBe("forbidden");
    writeFileSync(join(data, "imported", "mine.pdf"), PDF);
    expect(code(await linked(join(data, "imported", "mine.pdf")))).toBe("ok");
    symlinkSync("/dev/zero", join(work, "device.pdf"));
    expect(code(await linked(join(work, "device.pdf")))).toBe("forbidden");
    execFileSync("mkfifo", [join(work, "pipe.pdf")]);
    expect(code(await linked(join(work, "pipe.pdf")))).toBe("forbidden");
    expect(code(await linked(join(work, "gone.pdf")))).toBe("not_found");
  });

  it("reads an encoded path as the file it names", async () => {
    const { work, say, gateway, device, data } = setup();
    writeFileSync(join(data, "server.pdf"), PDF);
    const sneaky = `file://${work}/%2e%2e/data/server.pdf`;
    say(`[x](${sneaky})`);
    expect(code(await gateway.call(device.id, "file.read", { botId: "B1", messageId: "m1", link: linkHash(sneaky), offset: 0, length: 0 }))).toBe("forbidden");
  });

  it("takes a type only when the name and the first bytes agree", async () => {
    const mp4 = Buffer.from("\0\0\0\x18ftypisom\0\0\0\0", "latin1");
    const heic = Buffer.from("\0\0\0\x18ftypheic\0\0\0\0", "latin1");
    expect(sniff("a.png", PNG)).toBe("image/png");
    expect(sniff("a.pdf", PNG)).toBeNull();
    expect(sniff("a.jpg", PDF)).toBeNull();
    expect(sniff("a.mp4", mp4)).toBe("video/mp4");
    expect(sniff("a.mp4", heic)).toBeNull();
    expect(sniff("a.heic", heic)).toBe("application/octet-stream");
    // Never a type a page would render: saved only.
    expect(sniff("a.svg", Buffer.from("<svg xmlns='x'><script/></svg>"))).toBe("application/octet-stream");
    expect(sniff("a.svg", Buffer.from("hello"))).toBeNull();
    expect(sniff("a.html", Buffer.from("<svg>"))).toBeNull();
    const { file, linked } = setup();
    expect(code(await linked(file("fake.pdf", "not a pdf")))).toBe("forbidden");
    expect(code(await linked(file("notes.txt")))).toBe("forbidden");
  });

  it("refuses a file over the cap, and gives one at it", async () => {
    const { file, linked } = setup();
    const path = file("big.pdf");
    truncateSync(path, MAX_FILE_BYTES);
    expect(piece(await linked(path)).size).toBe(MAX_FILE_BYTES);
    truncateSync(path, MAX_FILE_BYTES + 1);
    expect(code(await linked(path))).toBe("too_large");
  });

  it("stops at a file changed between pieces or while one is read", async () => {
    let change: (() => void) | null = null;
    const { file, say, read } = setup(undefined, () => change?.());
    const path = file("a.pdf");
    say(link(path));
    const first = piece(await read(path));
    // Same size, another time.
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    expect(code(await read(path, { offset: MAX_FILE_CHUNK, version: first.version }))).toBe("changed");
    change = () => writeFileSync(path, Buffer.concat([PDF, PDF]));
    expect(code(await read(path))).toBe("changed");
  });

  it("gives nothing to a device revoked between pieces or while one is read", async () => {
    let revoke: (() => void) | null = null;
    const between = setup();
    const path = between.file("a.pdf");
    between.say(link(path));
    const first = piece(await between.read(path));
    between.devices.revoke(between.device.id);
    expect(code(await between.read(path, { offset: MAX_FILE_CHUNK, version: first.version }))).toBe("revoked");
    const during = setup(undefined, () => revoke?.());
    revoke = () => { during.devices.revoke(during.device.id); };
    const other = during.file("a.pdf");
    during.say(link(other));
    expect(code(await during.read(other))).toBe("revoked");
  });

  it("reads one piece a device at a time, and the chat is still answered", async () => {
    const held = gate();
    const { file, say, read, gateway, device } = setup(undefined, () => held.wait);
    const path = file("a.pdf");
    say(link(path));
    const first = read(path);
    expect(code(await read(path))).toBe("busy");
    expect(code(await gateway.call(device.id, "chat.read", { botId: "B1" }))).toBe("ok");
    held.open();
    expect(code(await first)).toBe("ok");
    expect(code(await read(path))).toBe("ok");
  });

  it("stops at a bot that leaves the device's scope while a piece is read", async () => {
    let narrow: (() => void) | null = null;
    const { file, say, read, devices, device } = setup(undefined, () => narrow?.());
    const path = file("a.pdf");
    say(link(path));
    narrow = () => { vi.spyOn(devices, "current").mockReturnValue({ ...device, bots: ["B2"] }); };
    expect(code(await read(path))).toBe("not_found");
  });

  it("refuses a link written inside botlingd's data folder, wherever it leads", async () => {
    const { data, file, linked } = setup();
    symlinkSync(file("a.pdf"), join(data, "out.pdf"));
    expect(code(await linked(join(data, "out.pdf")))).toBe("forbidden");
  });

  it("reads each file of a reply with Chinese captions, four pictures and several links in a sentence, from a dot folder", async () => {
    const { work, say, gateway, device } = setup();
    const dir = join(work, ".bot", "artifacts", "layout");
    mkdirSync(dir, { recursive: true });
    const names = ["list-dark", "chat-dark", "question-light", "t3-real", "list-light", "chat-light", "question-dark"].map((name) => `${name}.png`);
    for (const name of names) writeFileSync(join(dir, name), PNG);
    const at = (n: number) => url(join(dir, names[n]!));
    const text = [
      "下面的圖左邊是現在，右邊是新版。", "", "**首頁**", "", `![首頁，深色](${at(0)})`, `![聊天，深色](${at(1)})`, `![題目卡，淺色](${at(2)})`,
      `![T3 Code 官方的手機畫面](${at(3)})`, `其他圖：[首頁淺色](${at(4)})、[聊天淺色](${at(5)})、[題目卡深色](${at(6)})`,
    ].join("\n");
    expect(fileLinks(text)).toEqual(names.map((_, n) => at(n)));
    say(text);
    for (let n = 0; n < names.length; n++) {
      const answer = await gateway.call(device.id, "file.read", { botId: "B1", messageId: "m1", link: linkHash(at(n)), offset: 0, length: MAX_FILE_CHUNK });
      expect(piece(answer)).toMatchObject({ name: names[n], kind: "image", size: PNG.length });
    }
  });

  it("finds the file of a link in a table cell and of one written with a tab, as the page names them", async () => {
    const { file, say, gateway, device } = setup();
    const barred = file("a|b.pdf"), tabbed = file("c\td.pdf"), titled = file("e.pdf");
    say(`| file |\n|---|\n| [x](${barred.replace("|", "\\|")}) |\n\n[y](<${tabbed}>) [z](${titled}\t"title")`);
    // As the page draws them: the cell's bar alone, a tab as four spaces.
    for (const [drawn, name] of [[barred, "a|b.pdf"], [tabbed.replace("\t", "    "), "c\td.pdf"], [titled, "e.pdf"]] as const) {
      expect(piece(await gateway.call(device.id, "file.read", { botId: "B1", messageId: "m1", link: linkHash(drawn), offset: 0, length: 0 })).name).toBe(name);
    }
  });

  it("is not offered without botlingd's data folder", async () => {
    const { devices, device, daemon, root } = setup();
    const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(root), daemon });
    expect(gateway.readsFiles()).toBe(false);
    expect(code(await gateway.call(device.id, "file.read", { botId: "B1", messageId: "m1", link: "0".repeat(16), offset: 0, length: 0 }))).toBe("forbidden");
  });

  it("finds a line's links as the page does", () => {
    expect(fileLinks('![a](file:///x/a.png) [b](<file:///x/b c.pdf> "t") [c](/x/c.mp4) [w](https://x/y.pdf) [r](rel.pdf) [h](//x/y.pdf)'))
      .toEqual(["file:///x/a.png", "file:///x/b c.pdf", "/x/c.mp4"]);
    expect(fileLinks("~~~\n[a](file:///a.pdf)\n~~~\n``[b](file:///b.pdf)`` ` [c](file:///c.pdf)")).toEqual(["file:///c.pdf"]);
  });
});
