// Older lines for a paired phone (src/remote/older.ts, docs/remote-v1.md) over a scripted botlingd: only the chats the
// device already reads, checked again after the read; page by page back to the start, each page one frame; for reading
// only. `from` marks where a read's run without a gap begins; `render.get` and `file.read` find an older line only when
// told the line after it.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DeviceStore, sha256hex, type DeviceScope } from "../../src/remote/devices";
import { RemoteGateway, type CallResult } from "../../src/remote/gateway";
import { Journal } from "../../src/remote/journal";
import { fitsOneFrame, MAX_LINE_CHARS, type RemoteChat, type RemoteOlder } from "../../src/remote/wire";
import { FakeDaemon, fakeBot, gate, line, renderKey } from "../remote-fakes";
import { until } from "../helpers";

const many = (from: number, to: number, text = "words") => Array.from({ length: to - from }, (_, i) => line(`n${from + i}`, `${text} ${from + i}`));
const ids = (answer: RemoteOlder | RemoteChat) => answer.lines.map((item) => item.id);

function setup(scope: DeviceScope = { bots: "*", project: null }) {
  const dir = mkdtempSync(join(tmpdir(), "remote-older-"));
  const devices = new DeviceStore(dir);
  const offer = devices.createOffer(scope);
  const device = devices.completePairing(sha256hex(offer.secret), "phone", "t".repeat(43))!;
  const daemon = new FakeDaemon();
  daemon.bots_ = [fakeBot("B1", "alpha"), fakeBot("B2", "beta", { folder: "/other/beta" })];
  daemon.chats.set("B1", many(0, 250));
  daemon.chats.set("B2", many(0, 10, "theirs"));
  const gateway = new RemoteGateway({ hostId: "H1", hostName: "Mac", devices, journal: new Journal(dir), daemon });
  const call = (op: string, args: Record<string, unknown>) => gateway.call(device.id, op, args);
  return { devices, device, daemon, gateway, call };
}

function resultOf<T>(answer: CallResult): T {
  expect(answer).toMatchObject({ ok: true });
  return (answer as { result: T }).result;
}

describe("remote v1 older lines: chat.older", () => {
  it("pages back from what a read gave to the chat's start, every line once and in order", async () => {
    const { call, daemon } = setup();
    daemon.olderPage = 30;
    const read = resultOf<RemoteChat>(await call("chat.read", { botId: "B1" }));
    expect(read.from).toBe(read.lines[0]!.id);
    let got = ids(read), before = read.from!, more = read.more;
    while (more) {
      const page = resultOf<RemoteOlder>(await call("chat.older", { botId: "B1", before }));
      expect(page.lines.length).toBeGreaterThan(0);
      got = [...ids(page), ...got];
      before = page.lines[0]!.id;
      more = page.more;
    }
    expect(got).toEqual(many(0, 250).map((item) => item.id));
    expect(resultOf<RemoteOlder>(await call("chat.older", { botId: "B1", before: "n0" }))).toEqual({ botId: "B1", before: "n0", lines: [], more: false });
  });

  it("keeps to the limit, saying more when lines were left out, and passes over pages of dividers", async () => {
    const { call, daemon } = setup();
    const page = resultOf<RemoteOlder>(await call("chat.older", { botId: "B1", before: "n50", limit: 10 }));
    expect([ids(page)[0], ids(page).length, page.more]).toEqual(["n40", 10, true]);
    daemon.chats.set("B1", [line("a", "first"), ...Array.from({ length: 6 }, (_, i) => line(`d${i}`, "", { role: "divider" })), line("z", "last")]);
    daemon.olderPage = 2;
    daemon.olderReads = [];
    expect(ids(resultOf<RemoteOlder>(await call("chat.older", { botId: "B1", before: "z" })))).toEqual(["a"]);
    expect(daemon.olderReads.length).toBeGreaterThan(1);
  });

  it("keeps a page of long lines within one frame: the newest of them, and more", async () => {
    const { call, daemon } = setup();
    daemon.chats.set("B1", many(0, 60, "長".repeat(MAX_LINE_CHARS)));
    const page = resultOf<RemoteOlder>(await call("chat.older", { botId: "B1", before: "n59", limit: 80 }));
    expect(fitsOneFrame(page)).toBe(true);
    expect(page.lines.length).toBeLessThan(59);
    expect(ids(page).at(-1)).toBe("n58");
    expect(page.more).toBe(true);
  });

  it("gives an older line's question and approval for reading only", async () => {
    const { call, daemon } = setup();
    daemon.chats.set("B1", [line("q", "Which?", { choices: [{ label: "A", detail: null, recommended: false, action: null }], chosen: null }), line("z", "last")]);
    const read = resultOf<RemoteChat>(await call("chat.read", { botId: "B1" }));
    expect(read.lines[0]!.answerable).toBe(true);
    const page = resultOf<RemoteOlder>(await call("chat.older", { botId: "B1", before: "z" }));
    expect(page.lines[0]).toMatchObject({ id: "q", answerable: false, elsewhere: true });
  });

  it("refuses a bot out of the device's scope, a line not in that chat and extra or missing arguments", async () => {
    const { call, daemon } = setup({ bots: ["B1"], project: null });
    for (const botId of ["B2", "nope"]) expect(await call("chat.older", { botId, before: "n5" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(daemon.olderReads).toEqual([]);
    expect(await call("chat.older", { botId: "B1", before: "gone" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    for (const args of [{ botId: "B1" }, { botId: "B1", before: "" }, { botId: "B1", before: "n5", limit: 81 }, { botId: "B1", before: "n5", limit: 0 }, { botId: "B1", before: "n5", bytes: 10 }]) {
      expect(await call("chat.older", args), JSON.stringify(args)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
  });

  it("finds no chart for a bot out of the device's scope, told the line after it or not", async () => {
    const { call, daemon } = setup({ bots: ["B2"], project: null });
    const chart = "a".repeat(64);
    daemon.chats.set("B1", [line("old", `<render id="${chart}"/>`, { htmlRenders: [{ id: chart, title: "Chart" }] }), ...many(0, 100)]);
    daemon.renders.set(renderKey("B1", "old", chart), "<!doctype html><p>x</p>");
    expect(await call("render.get", { botId: "B1", id: chart, before: "n0" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(daemon.olderReads).toEqual([]);
  });

  it("says where a read's run starts after lines were left out to fit one frame", async () => {
    const { call, daemon } = setup();
    daemon.chats.set("B1", many(0, 80, "長".repeat(MAX_LINE_CHARS)));
    const read = resultOf<RemoteChat>(await call("chat.read", { botId: "B1", limit: 80 }));
    expect(read.lines.length).toBeLessThan(80);
    expect(read.from).toBe(read.lines[0]!.id);
  });

  it("gives nothing to a device revoked, or a bot gone from its scope, while the page was read", async () => {
    for (const change of ["revoked", "scope"] as const) {
      const { call, daemon, devices, device } = setup();
      const held = gate();
      daemon.older = async (botId, before) => { daemon.olderReads.push(`${botId}/${before}`); await held.wait; return { messages: many(0, 3), more: false }; };
      const answer = call("chat.older", { botId: "B1", before: "n50" });
      await until(async () => (daemon.olderReads.length ? true : null), { what: "the page asked" });
      if (change === "revoked") devices.revoke(device.id);
      else { const record = devices.current(device.id)!; devices.current = () => ({ ...record, bots: ["B2"], project: null }); }
      held.open();
      const got = await answer;
      expect(got, change).toMatchObject({ ok: false, error: { code: change === "revoked" ? "revoked" : "not_found" } });
      expect(JSON.stringify(got)).not.toContain("words");
    }
  });
});

describe("remote v1 older lines: a read's run, charts", () => {
  it("starts `from` after a gap: an open approval pulled from further back is not part of the run", async () => {
    const { call, daemon } = setup();
    const choice = { label: "Allow", detail: null, recommended: false, action: "allowOnce" as const };
    daemon.chats.set("B1", [line("ap", "Run?", { choices: [choice, { ...choice, label: "Deny", action: "deny" as const }], chosen: null, approval: { tool: "Bash", expires: null } }), ...many(0, 100)]);
    const read = resultOf<RemoteChat>(await call("chat.read", { botId: "B1", limit: 10 }));
    expect(ids(read)).toContain("ap");
    expect(read.from).toBe("n90");
  });

  it("gives an older line's chart only when told the line after it", async () => {
    const { call, daemon } = setup();
    const chart = "a".repeat(64);
    daemon.chats.set("B1", [line("old", `<render id="${chart}"/>`, { htmlRenders: [{ id: chart, title: "Chart" }] }), ...many(0, 100)]);
    daemon.renders.set(renderKey("B1", "old", chart), "<!doctype html><p>x</p>");
    expect(await call("render.get", { botId: "B1", id: chart })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(resultOf(await call("render.get", { botId: "B1", id: chart, before: "n0" }))).toMatchObject({ id: chart });
    expect(await call("render.get", { botId: "B1", id: "b".repeat(64), before: "n0" })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });
});
