// Phase 4 of the v3 window on Core v5: the v3 built-ins' web parts served safely (src/main-v3/v5-adapter/plugin-compat.ts),
// their rows and slots in `PluginsView` (plugins-bridge.ts), their host-only requests answered with an explicit error,
// and the reversible default for which core the window runs on (core-client-like.ts). Every view is checked with the
// renderer's own `PluginsView` / `WebPluginSpecView` schemas.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Command, PluginsView, WebPluginSpecView } from "../../src/contract";
import type { PilotInput, PilotPlugin, PilotResult } from "../../src/contract/pilot";
import { V5CoreClient, ownRequest, type V5Connection } from "../../src/main-v3/v5-adapter/client";
import {
  CORE_V3_FLAG, CORE_V5_FRONTEND_FLAG, FRONTEND_DEFAULT_FIELD, frontendCore, frontendCoreDefault, frontendDataDir,
} from "../../src/main-v3/v5-adapter/core-client-like";
import { InstalledPlugins } from "../../src/main-v3/v5-adapter/installed-plugins";
import { LocalStore } from "../../src/main-v3/v5-adapter/local-store";
import {
  FILE_BYTES, HOST_CALLS_NOTE, HOST_ONLY_FAILURE, MANIFEST_BYTES, PluginCompat, ROUTED_NOTE, WEB_BYTES, answerCompatCommand, insideParts,
  openInside, readCompatPlugin, safeFolder,
} from "../../src/main-v3/v5-adapter/plugin-compat";
import { pluginsView, readBuiltinPlugins, type BuiltinScan } from "../../src/main-v3/v5-adapter/plugins-bridge";

const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "v5-compat-")));
  temps.push(dir);
  return dir;
}

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const WEB_ONLY = "botling.chat-extras";
const WITH_HOST = "botling.note";
const ROUTINES = "botling.routines";
const MATH = "ccb-latex";

/** A build's `builtin-plugins` folder with four plugins shaped as the real ones are (web only, web + host, routines, ccb-latex). */
function fixture(): { dir: string; scan: () => BuiltinScan } {
  const dir = tempDir();
  write(join(dir, WEB_ONLY, "package.json"), JSON.stringify({
    name: WEB_ONLY, version: "1.2.0", displayName: "Chat extras",
    ccb: { web: "dist/web.js", styles: ["dist/extras.css"], contributes: { settings: { fold: { type: "boolean", title: "Fold", default: true }, token: { type: "string", title: "Token", secret: true } } } },
  }));
  write(join(dir, WEB_ONLY, "dist", "web.js"), "export default function activate() {}");
  write(join(dir, WEB_ONLY, "dist", "extras.css"), "body{}");
  write(join(dir, WEB_ONLY, "dist", "fonts", "a.woff2"), Buffer.from([1, 2, 3]));
  write(join(dir, WEB_ONLY, "dist", "secret.txt"), "not a web file");
  write(join(dir, WITH_HOST, "package.json"), JSON.stringify({
    name: WITH_HOST, version: "2.0.0",
    ccb: { web: "dist/web.js", host: "dist/host.js", contributes: { views: [{ id: `${WITH_HOST}.tab`, title: "Note", where: "mainTab", icon: "note.text" }] } },
  }));
  write(join(dir, WITH_HOST, "dist", "web.js"), "export const note = 1;");
  write(join(dir, WITH_HOST, "dist", "host.js"), "module.exports = {};");
  write(join(dir, ROUTINES, "package.json"), JSON.stringify({
    name: ROUTINES, version: "1.0.0",
    ccb: { web: "ui.js", host: "host.js", permissions: ["routines"], contributes: { views: [{ id: `${ROUTINES}.panel`, title: "Routines", where: "chatHeader" }] } },
  }));
  write(join(dir, ROUTINES, "ui.js"), "export const routines = 1;");
  write(join(dir, ROUTINES, "host.js"), "module.exports = {};");
  write(join(dir, MATH, "package.json"), JSON.stringify({
    name: MATH, version: "0.3.0",
    ccb: { web: "dist/web.js", styles: ["dist/katex.min.css"], contributes: { commands: [{ id: `${MATH}.insert`, title: "Insert formula", key: "cmd+shift+m" }] } },
  }));
  write(join(dir, MATH, "dist", "web.js"), "export const math = 1;");
  write(join(dir, MATH, "dist", "katex.min.css"), ".katex{}");
  return { dir, scan: () => readBuiltinPlugins(dir) };
}

function compatOf(dir: string, scan: () => BuiltinScan) {
  const audit: string[] = [];
  let changed = 0;
  const compat = new PluginCompat({ dir, builtins: scan, audit: (entry) => audit.push(entry), changed: () => { changed += 1; } });
  return { compat, audit, changes: () => changed };
}

function byName(view: PluginsView, name: string) {
  const row = view.plugins.find((one) => one.name === name);
  expect(row, name).toBeDefined();
  return row!;
}

const corePlugin = (pluginId: string): PilotPlugin => ({ pluginId, revision: `${pluginId}-r1`, version: "1.0.0" });

describe("plugin-compat: link-free, size-capped reads", () => {
  it("takes only paths inside the plugin folder", () => {
    expect(insideParts("dist/web.js")).toEqual(["dist", "web.js"]);
    expect(insideParts("./ui.js")).toEqual(["ui.js"]);
    for (const bad of ["", "/etc/passwd", "../x.css", "dist/../../x", ".hidden/x.css", "dist/.x", "a\\b", "a\u0000b"]) expect(insideParts(bad), bad).toBeNull();
  });

  it("refuses a linked file, a linked folder on the way and a linked plugin folder, and reads a plain file", () => {
    const dir = tempDir();
    const root = join(dir, "plug");
    write(join(root, "dist", "ok.js"), "ok");
    write(join(dir, "outside", "secret.js"), "secret");
    symlinkSync(join(dir, "outside", "secret.js"), join(root, "dist", "link.js"));
    symlinkSync(join(dir, "outside"), join(root, "linked"));
    symlinkSync(root, join(dir, "alias"));
    const good = openInside(root, ["dist", "ok.js"], 100);
    expect(good.ok && good.bytes?.toString()).toBe("ok");
    expect(openInside(root, ["dist", "link.js"], 100)).toMatchObject({ ok: false, problem: expect.stringMatching(/cannot be opened/) });
    expect(openInside(root, ["linked", "secret.js"], 100)).toMatchObject({ ok: false, problem: expect.stringMatching(/link or not a folder/) });
    expect(openInside(join(dir, "alias"), ["dist", "ok.js"], 100)).toMatchObject({ ok: false, problem: expect.stringMatching(/plugin folder is a link/) });
    // The folder view core's readManifest reads through sees a link as absent.
    const folder = safeFolder(root);
    expect(folder.exists("dist/ok.js")).toBe(true);
    expect(folder.exists("dist/link.js")).toBe(false);
    expect(folder.exists("linked")).toBe(false);
    expect(folder.read("linked/secret.js")).toBeNull();
    expect(folder.list("linked")).toEqual([]);
    expect(folder.list("dist")).toEqual(["link.js", "ok.js"]);
  });

  it("refuses a file one byte over its cap and takes one exactly at it", () => {
    const dir = tempDir();
    write(join(dir, "p", "at.js"), Buffer.alloc(64, 0x61));
    write(join(dir, "p", "over.js"), Buffer.alloc(65, 0x61));
    expect(openInside(join(dir, "p"), ["at.js"], 64)).toMatchObject({ ok: true, size: 64 });
    expect(openInside(join(dir, "p"), ["over.js"], 64)).toMatchObject({ ok: false, problem: expect.stringMatching(/larger than 64 bytes/) });
  });

  it("reads a manifest, refusing a linked or oversized one, one that names another plugin, and a web part outside the folder", () => {
    const { dir } = fixture();
    const read = readCompatPlugin(dir, WEB_ONLY);
    expect(read).toMatchObject({ name: WEB_ONLY, version: "1.2.0", hasHost: false, web: ["dist", "web.js"], styles: ["dist/extras.css"] });
    // A secret setting is never handed to the page.
    expect(typeof read !== "string" && read.settings).toEqual({ fold: true });
    expect(readCompatPlugin(dir, MATH)).toMatchObject({ commands: [{ id: `${MATH}.insert`, title: "Insert formula", key: "cmd+shift+m" }] });

    write(join(dir, "elsewhere", "package.json"), JSON.stringify({ name: "botling.linked", version: "1.0.0", ccb: { web: "w.js" } }));
    mkdirSync(join(dir, "botling.linked"));
    symlinkSync(join(dir, "elsewhere", "package.json"), join(dir, "botling.linked", "package.json"));
    expect(readCompatPlugin(dir, "botling.linked")).toMatch(/cannot be opened/);
    write(join(dir, "botling.big", "package.json"), JSON.stringify({ name: "botling.big", version: "1.0.0", pad: "x".repeat(MANIFEST_BYTES) }));
    expect(readCompatPlugin(dir, "botling.big")).toMatch(/larger than/);
    write(join(dir, "botling.other", "package.json"), JSON.stringify({ name: "botling.someone", version: "1.0.0", ccb: { web: "w.js" } }));
    expect(readCompatPlugin(dir, "botling.other")).toMatch(/names "botling\.someone"/);
    write(join(dir, "botling.climb", "package.json"), JSON.stringify({ name: "botling.climb", version: "1.0.0", ccb: { web: "../botling.note/dist/web.js" } }));
    expect(readCompatPlugin(dir, "botling.climb")).toMatch(/not a path inside its folder/);
    expect(readCompatPlugin(dir, "../etc")).toMatch(/Not a plugin name/);
  });

  it("reads every repo built-in's manifest that has a web part with no problem", () => {
    const repo = join(__dirname, "../../builtin-plugins");
    const scan = readBuiltinPlugins(repo);
    const withWeb = scan.plugins.filter((one) => one.parts.includes("web"));
    expect(withWeb.length).toBeGreaterThanOrEqual(13);
    for (const info of withWeb) expect(typeof readCompatPlugin(repo, info.name), info.name).toBe("object");
  });
});

describe("plugin-compat: plugins.web, plugins.file, plugins.panel", () => {
  it("serves every built-in web part with its stylesheets on the chat origin, each valid for the page", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    const specs = compat.webSpecs().map((spec) => WebPluginSpecView.parse(spec));
    expect(specs.map((spec) => spec.name).sort()).toEqual([MATH, WITH_HOST, ROUTINES, WEB_ONLY].sort());
    const extras = specs.find((spec) => spec.name === WEB_ONLY)!;
    expect(extras).toMatchObject({ builtIn: true, version: "1.2.0", source: "export default function activate() {}", settings: { fold: true } });
    expect(extras.styles).toEqual([`botling-chat://chat/plugin-files/${WEB_ONLY}/dist/extras.css`]);
    expect(specs.find((spec) => spec.name === MATH)!.commands).toEqual([{ id: `${MATH}.insert`, title: "Insert formula", key: "cmd+shift+m" }]);
  });

  it("leaves out a web part that became a link or grew past the cap, and serves one exactly at the cap (CS-10)", () => {
    const { dir, scan } = fixture();
    const { compat, audit } = compatOf(dir, scan);
    rmSync(join(dir, WITH_HOST, "dist", "web.js"));
    write(join(dir, "outside.js"), "stolen");
    symlinkSync(join(dir, "outside.js"), join(dir, WITH_HOST, "dist", "web.js"));
    write(join(dir, MATH, "dist", "web.js"), Buffer.alloc(WEB_BYTES + 1, 0x61));
    write(join(dir, WEB_ONLY, "dist", "web.js"), Buffer.alloc(WEB_BYTES, 0x61));
    const specs = compat.webSpecs();
    expect(specs.map((spec) => spec.name).sort()).toEqual([ROUTINES, WEB_ONLY].sort());
    expect(WebPluginSpecView.parse(specs.find((spec) => spec.name === WEB_ONLY)).source).toHaveLength(WEB_BYTES);
    expect(audit.join("\n")).toMatch(/botling\.note.*cannot be opened/);
    expect(audit.join("\n")).toMatch(/ccb-latex.*larger than/);
  });

  it("serves only a stylesheet the manifest names or a font beside one, never a link, a dot-path or another file", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    expect(compat.file(WEB_ONLY, "dist/extras.css")).toEqual({ data: Buffer.from("body{}").toString("base64"), type: "text/css; charset=utf-8" });
    expect(compat.file(WEB_ONLY, "dist/fonts/a.woff2")).toMatchObject({ type: "font/woff2" });
    expect(compat.file(WEB_ONLY, "dist/secret.txt")).toBeNull();
    expect(compat.file(WEB_ONLY, "package.json")).toBeNull();
    expect(compat.file(WEB_ONLY, "dist/web.js")).toBeNull();
    expect(compat.file(WEB_ONLY, "../botling.note/dist/web.js")).toBeNull();
    expect(compat.file(WEB_ONLY, "dist/.hidden.css")).toBeNull();
    expect(compat.file("botling.unknown", "dist/extras.css")).toBeNull();
    write(join(dir, "evil.woff2"), "x");
    symlinkSync(join(dir, "evil.woff2"), join(dir, WEB_ONLY, "dist", "fonts", "b.woff2"));
    expect(compat.file(WEB_ONLY, "dist/fonts/b.woff2")).toBeNull();
    write(join(dir, WEB_ONLY, "dist", "fonts", "huge.woff2"), Buffer.alloc(FILE_BYTES + 1));
    expect(compat.file(WEB_ONLY, "dist/fonts/huge.woff2")).toBeNull();
  });

  it("answers a view's frame, says a missing view, and passes other plugins' names on (CS-01)", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    expect(compat.panel(WITH_HOST, `${WITH_HOST}.tab`)).toEqual({ ok: true, result: { title: "Note", source: "export const note = 1;", settings: {} } });
    expect(compat.panel(WITH_HOST, "tab")).toMatchObject({ ok: false, error: { code: "not_found" } });
    for (const name of ["constructor", "__proto__", "toString", "botling.v5-events"]) expect(compat.panel(name, "x"), name).toBeNull();
    expect(compat.serves("constructor")).toBe(false);
  });
});

describe("plugin-compat: host-only requests and page reports", () => {
  it("answers a program part's call or command with an explicit error, never a silent drop, and leaves other plugins' alone", () => {
    const { dir, scan } = fixture();
    const { compat, audit } = compatOf(dir, scan);
    const ask = (cmd: unknown) => answerCompatCommand(Command.parse(cmd), compat);
    expect(ask({ type: "plugins.call", name: WITH_HOST, method: "read", params: {}, from: "frame" }))
      .toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringMatching(/host-only API of "botling\.note".*v3-compatible plugin host/) } });
    expect(ask({ type: "plugins.call", name: WEB_ONLY, method: "x", params: {}, from: "chat" }))
      .toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringMatching(/no program part/) } });
    expect(ask({ type: "plugins.command", id: `${MATH}.insert` })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(ask({ type: "plugins.command", id: `${WITH_HOST}.refresh` })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(ask({ type: "plugins.tileImages", name: WITH_HOST, botId: "p1", data: "{}" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
    // A virtual plugin's or Core v5's own command is not the compat layer's to answer.
    expect(ask({ type: "plugins.call", name: "botling.v5-events", method: "center", params: {}, from: "frame" })).toBeNull();
    expect(ask({ type: "plugins.command", id: "botling.v5-updates.reloadUi" })).toBeNull();
    expect(ask({ type: "chat.read", botId: "p1" })).toBeNull();
    // Logged once per plugin and request, however often it is asked.
    ask({ type: "plugins.call", name: WITH_HOST, method: "read", params: {}, from: "frame" });
    expect(audit.filter((line) => line.includes("botling.note.read"))).toHaveLength(1);
  });

  it("routes a routines-capable built-in's list and change to the adapter's routines commands, refusing bad parameters", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    const route = (cmd: unknown) => compat.route(Command.parse(cmd));
    expect(route({ type: "plugins.call", name: ROUTINES, method: "list", params: { botId: "p1" }, from: "frame" })).toEqual({ type: "routines.list", botId: "p1" });
    expect(route({ type: "plugins.call", name: ROUTINES, method: "change", params: { botId: "p1", operation: "pause", id: "r1" }, from: "frame" }))
      .toEqual({ type: "routines.change", botId: "p1", operation: "pause", id: "r1" });
    // It never creates one, as v3's Plugin API does not.
    expect(route({ type: "plugins.call", name: ROUTINES, method: "change", params: { botId: "p1", operation: "create", id: "r1" }, from: "frame" }))
      .toMatchObject({ ok: false, error: { code: "bad_request" } });
    expect(route({ type: "plugins.call", name: ROUTINES, method: "list", params: { botId: "../x" }, from: "frame" })).toMatchObject({ ok: false, error: { code: "bad_request" } });
    // Without the routines permission, or another method: not routed.
    expect(route({ type: "plugins.call", name: WITH_HOST, method: "list", params: { botId: "p1" }, from: "frame" })).toBeNull();
    expect(route({ type: "plugins.call", name: ROUTINES, method: "other", params: {}, from: "frame" })).toBeNull();
  });

  it("turns a web part that threw in the page off, once, says why on its row and drops its slots (CS-11, CS-14)", () => {
    const { dir, scan } = fixture();
    const { compat, changes } = compatOf(dir, scan);
    expect(compat.overlay().surfaces.mainTabs?.map((tab) => tab.id)).toEqual([`${WITH_HOST}.tab`]);
    answerCompatCommand(Command.parse({ type: "plugins.failed", name: WITH_HOST, message: "boom\nline" }), compat);
    answerCompatCommand(Command.parse({ type: "plugins.failed", name: WITH_HOST, message: "boom again" }), compat);
    expect(changes()).toBe(1);
    expect(compat.webSpecs().map((spec) => spec.name)).not.toContain(WITH_HOST);
    expect(compat.panel(WITH_HOST, `${WITH_HOST}.tab`)).toMatchObject({ ok: false, error: { code: "conflict" } });
    const overlay = compat.overlay();
    expect(overlay.surfaces.mainTabs).toBeUndefined();
    const view = PluginsView.parse(pluginsView({ builtins: scan(), core: { ok: true, plugins: [] }, compat: overlay }));
    expect(byName(view, WITH_HOST).failure).toMatch(/failed in the chat page.*boom\\nline/);
    expect(byName(view, WITH_HOST).panels).toEqual([]);
  });
});

describe("plugin-compat: CS-03 boundaries", () => {
  it("refuses an undeclared stylesheet beside a declared one and a font outside the stylesheet's folder or in a sibling-prefix folder", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    write(join(dir, WEB_ONLY, "dist", "other.css"), "body{color:red}");
    write(join(dir, WEB_ONLY, "other", "a.woff2"), Buffer.from([1]));
    write(join(dir, WEB_ONLY, "dist2", "a.woff2"), Buffer.from([1]));
    write(join(dir, WEB_ONLY, "dist", "b.woff2"), Buffer.from([1]));
    expect(compat.file(WEB_ONLY, "dist/other.css")).toBeNull();
    expect(compat.file(WEB_ONLY, "other/a.woff2")).toBeNull();
    expect(compat.file(WEB_ONLY, "dist2/a.woff2")).toBeNull();
    expect(compat.file(WEB_ONLY, "dist/b.woff2")).toMatchObject({ type: "font/woff2" });
  });

  it("refuses a folder, a FIFO (without blocking), \".\", \"./\" and a path over 1,000 characters", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    mkdirSync(join(dir, WEB_ONLY, "dist", "fonts", "dir.woff2"));
    expect(compat.file(WEB_ONLY, "dist/fonts/dir.woff2")).toBeNull();
    execFileSync("mkfifo", [join(dir, WEB_ONLY, "dist", "fonts", "pipe.woff2")]);
    expect(compat.file(WEB_ONLY, "dist/fonts/pipe.woff2")).toBeNull();
    for (const path of [".", "./", `dist/fonts/${"a".repeat(1_000)}.woff2`]) {
      expect(insideParts(path), path).toBeNull();
      expect(compat.file(WEB_ONLY, path), path).toBeNull();
    }
  });

  it("reads a plugin folder reached through a linked folder above it, and refuses a file whose real path left it", () => {
    const { dir } = fixture();
    const via = join(tempDir(), "via");
    symlinkSync(dir, via);
    expect(openInside(join(via, WEB_ONLY), ["dist", "extras.css"], FILE_BYTES)).toMatchObject({ ok: true });
    const outside = tempDir();
    write(join(outside, "x.css"), "x");
    symlinkSync(join(outside), join(dir, WEB_ONLY, "out"));
    expect(openInside(join(dir, WEB_ONLY), ["out", "x.css"], FILE_BYTES)).toMatchObject({ ok: false });
  });

  it("refuses plugins.file and the routines route once the web part failed in the page", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    const list = Command.parse({ type: "plugins.call", name: ROUTINES, method: "list", params: { botId: "p1" }, from: "frame" });
    expect(compat.file(WEB_ONLY, "dist/extras.css")).not.toBeNull();
    expect(compat.route(list)).toEqual({ type: "routines.list", botId: "p1" });
    compat.failed(WEB_ONLY, "boom");
    compat.failed(ROUTINES, "boom");
    expect(compat.file(WEB_ONLY, "dist/extras.css")).toBeNull();
    expect(compat.file(WEB_ONLY, "dist/fonts/a.woff2")).toBeNull();
    expect(compat.route(list)).toBeNull();
    // Not routed, so it gets the explicit host-only refusal instead of reaching routines.list.
    expect(answerCompatCommand(list, compat)).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it("refuses a frame's plugins.command whose id names its plugin but whose name is another's or missing", () => {
    const served = (name: string) => name === WITH_HOST || name === WEB_ONLY;
    const command = (fields: Record<string, unknown>) => Command.parse({ type: "plugins.command", id: `${WITH_HOST}.x`, from: "frame", ...fields });
    expect(ownRequest(command({ name: WITH_HOST }), { plugin: WITH_HOST }, served)).toBe(true);
    expect(ownRequest(command({ name: WEB_ONLY }), { plugin: WITH_HOST }, served)).toBe(false);
    expect(ownRequest(command({ name: WEB_ONLY }), { plugin: WEB_ONLY }, served)).toBe(false);
    expect(ownRequest(command({}), { plugin: WITH_HOST }, served)).toBe(false);
    expect(ownRequest(Command.parse({ type: "plugins.command", id: `${WITH_HOST}x.y`, from: "frame", name: WITH_HOST }), { plugin: WITH_HOST }, served)).toBe(false);
  });

  it("refuses a routines call with an extra field, an empty id or one over 2,200 characters", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    const route = (params: unknown, method = "change") => compat.route(Command.parse({ type: "plugins.call", name: ROUTINES, method, params, from: "frame" }));
    const bad = { ok: false, error: { code: "bad_request" } };
    expect(route({ botId: "p1" }, "list")).toEqual({ type: "routines.list", botId: "p1" });
    expect(route({ botId: "p1", extra: 1 }, "list")).toMatchObject(bad);
    expect(route({ botId: "p1", operation: "pause", id: "r1", extra: true })).toMatchObject(bad);
    expect(route({ botId: "p1", operation: "pause", id: "" })).toMatchObject(bad);
    expect(route({ botId: "p1", operation: "cancel", id: "r".repeat(2_201) })).toMatchObject(bad);
    expect(route({ botId: "p1", operation: "cancel", id: "r".repeat(2_200) })).toEqual({ type: "routines.change", botId: "p1", operation: "cancel", id: "r".repeat(2_200) });
  });
});

describe("pluginsView with the compat overlay", () => {
  it("runs a web-only built-in with no failure, says a host plugin's host-only calls fail, and fills v3's slots", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    const view = PluginsView.parse(pluginsView({ builtins: scan(), core: { ok: true, plugins: [corePlugin("botling.memory")] }, compat: compat.overlay() }));
    expect(byName(view, WEB_ONLY)).toMatchObject({ failure: null, hostState: "none" });
    expect(byName(view, MATH)).toMatchObject({ failure: null, commands: [{ id: `${MATH}.insert`, title: "Insert formula", registered: false }] });
    expect(byName(view, WITH_HOST)).toMatchObject({ failure: HOST_ONLY_FAILURE, hostState: "failed", panels: [{ id: `${WITH_HOST}.tab`, title: "Note" }] });
    expect(view.mainTabs).toEqual([{ plugin: WITH_HOST, id: `${WITH_HOST}.tab`, title: "Note", icon: "note.text", forRole: "any" }]);
    expect(view.chatHeaderViews).toEqual([{ plugin: ROUTINES, id: `${ROUTINES}.panel`, title: "Routines" }]);
    // Its program part's routines calls are answered here, so it is not shown as broken; the row says how it runs.
    expect(byName(view, ROUTINES)).toMatchObject({ failure: null, skipped: [ROUTED_NOTE] });
    expect(view.keybindings?.map((one) => one.command)).toEqual([`${MATH}.insert`]);
    expect(byName(view, "botling.memory").failure).toBeNull();
  });

  it("serves a bridged plugin's web part beside its Core v5 counterpart and notes its v3 host calls", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    const view = PluginsView.parse(pluginsView({ builtins: scan(), core: { ok: true, plugins: [corePlugin(WITH_HOST)] }, compat: compat.overlay() }));
    const note = byName(view, WITH_HOST);
    expect(note).toMatchObject({ failure: null, hostState: "running", installedFrom: `core-v5:${WITH_HOST}@${WITH_HOST}-r1` });
    expect(note.skipped).toEqual([HOST_CALLS_NOTE]);
    expect(view.mainTabs?.map((tab) => tab.id)).toEqual([`${WITH_HOST}.tab`]);
  });

  it("names a web part it could not read on the row instead of hiding the plugin", () => {
    const { dir, scan } = fixture();
    // The build listed it (its manifest was plain then); by the time its web part is served, its manifest is a link.
    const listed = scan();
    rmSync(join(dir, WEB_ONLY, "package.json"));
    write(join(dir, "real.json"), JSON.stringify({ name: WEB_ONLY, version: "1.0.0", ccb: { web: "dist/web.js" } }));
    symlinkSync(join(dir, "real.json"), join(dir, WEB_ONLY, "package.json"));
    const { compat } = compatOf(dir, () => listed);
    const view = PluginsView.parse(pluginsView({ builtins: listed, core: { ok: true, plugins: [] }, compat: compat.overlay() }));
    expect(byName(view, WEB_ONLY).failure).toMatch(/cannot be opened/);
    expect(compat.webSpecs().map((spec) => spec.name)).not.toContain(WEB_ONLY);
  });

  it("keeps every slot within the contract when Core v5 cannot be read (the rows say why, no slot is offered)", () => {
    const { dir, scan } = fixture();
    const { compat } = compatOf(dir, scan);
    const view = PluginsView.parse(pluginsView({ builtins: scan(), core: { ok: false, problem: "Core v5 answered 503" }, compat: compat.overlay() }));
    for (const row of view.plugins) expect(row.failure).toMatch(/503/);
    expect(view.mainTabs).toBeUndefined();
  });
});

describe("the client: a served built-in's frame and the chat page", () => {
  function clientOf(dir: string, scan: () => BuiltinScan) {
    const posts: PilotInput["type"][] = [];
    const connection = (): V5Connection => ({
      connect: () => undefined,
      post: async (input): Promise<PilotResult> => {
        posts.push(input.type);
        if (input.type === "plugins") return { ok: true, value: [] };
        if (input.type === "bots") return { ok: true, value: [] };
        return { ok: true, value: null };
      },
      upload: async () => ({ ok: false, status: 503 }),
      download: async () => ({ ok: false, status: 503 }),
      close: async () => undefined,
    });
    const client = new V5CoreClient({
      onEvent: () => undefined, audit: () => undefined, connection, store: new LocalStore(null, "en"), builtins: scan, mergeMs: 0,
      compat: (changed) => new PluginCompat({ dir, builtins: scan, audit: () => undefined, changed }),
    });
    return { client, posts };
  }

  it("answers plugins.web and plugins.file, lets a served built-in's frame ask about itself only, and lists its rows", async () => {
    const { dir, scan } = fixture();
    const { client } = clientOf(dir, scan);
    client.start();
    try {
      const web = await client.request(Command.parse({ type: "plugins.web" }));
      expect(web.ok && (web.result as { specs: WebPluginSpecView[] }).specs.map((spec) => spec.name).sort()).toEqual([MATH, WITH_HOST, ROUTINES, WEB_ONLY].sort());
      const file = await client.request(Command.parse({ type: "plugins.file", name: MATH, path: "dist/katex.min.css" }));
      expect(file).toMatchObject({ ok: true, result: { type: "text/css; charset=utf-8" } });
      expect(await client.request(Command.parse({ type: "plugins.file", name: MATH, path: "package.json" }))).toMatchObject({ ok: false });
      // Its own frame, about itself: answered (here, the explicit host-only refusal); another plugin's name: refused before anything runs.
      const own = await client.request(Command.parse({ type: "plugins.call", name: WITH_HOST, method: "read", params: {}, from: "frame" }), undefined, { plugin: WITH_HOST });
      expect(own).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringMatching(/host-only API/) } });
      // The routines popover's own call goes to the adapter's routines commands (here: no such bot), not the host-only refusal.
      const routed = await client.request(Command.parse({ type: "plugins.call", name: ROUTINES, method: "list", params: { botId: "p1" }, from: "frame" }), undefined, { plugin: ROUTINES });
      expect(routed).toMatchObject({ ok: false, error: { code: "not_found", message: expect.stringMatching(/No bot "p1"/) } });
      const other = await client.request(Command.parse({ type: "plugins.panel", name: WITH_HOST, panel: `${WITH_HOST}.tab` }), undefined, { plugin: WEB_ONLY });
      expect(other).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringMatching(/not sent/) } });
      const panel = await client.request(Command.parse({ type: "plugins.panel", name: WITH_HOST, panel: `${WITH_HOST}.tab` }), undefined, { plugin: WITH_HOST });
      expect(panel).toMatchObject({ ok: true, result: { title: "Note" } });
      const list = await client.request(Command.parse({ type: "plugins.list" }));
      if (!list.ok) throw new Error(list.error.message);
      const view = PluginsView.parse(list.result);
      expect(byName(view, WEB_ONLY).failure).toBeNull();
      expect(view.mainTabs?.map((tab) => tab.id)).toEqual([`${WITH_HOST}.tab`]);
    } finally {
      await client.stop();
    }
  });

  it("ownRequest admits a served built-in's frame only about its own panel, call or command", () => {
    const served = (name: string) => name === WITH_HOST;
    const call = Command.parse({ type: "plugins.call", name: WITH_HOST, method: "x", params: {}, from: "frame" });
    expect(ownRequest(call, { plugin: WITH_HOST }, served)).toBe(true);
    expect(ownRequest(call, { plugin: WITH_HOST })).toBe(false);
    expect(ownRequest(call, { plugin: WEB_ONLY }, served)).toBe(false);
    expect(ownRequest(Command.parse({ type: "plugins.command", id: `${WITH_HOST}.x`, from: "frame", name: WITH_HOST }), { plugin: WITH_HOST }, served)).toBe(true);
    expect(ownRequest(Command.parse({ type: "plugins.command", id: "botling.other.x", from: "frame", name: WITH_HOST }), { plugin: WITH_HOST }, served)).toBe(false);
    expect(ownRequest(Command.parse({ type: "chat.read", botId: "p1" }), { plugin: WITH_HOST }, served)).toBe(false);
  });
});

describe("which core the window runs on: rollback precedence", () => {
  it("--core-v3 / BOTLING_FRONTEND_CORE=v3 win over everything, then --core-v5-frontend / =v5, then the packaged default", () => {
    expect(frontendCore({})).toBe("v3");
    expect(frontendCore({}, [], true)).toBe("v5");
    expect(frontendCore({}, [], "true")).toBe("v3");
    expect(frontendCore({}, [CORE_V5_FRONTEND_FLAG])).toBe("v5");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "v5" })).toBe("v5");
    // The instant rollback: over the flag, the variable and the packaged default alike.
    expect(frontendCore({}, [CORE_V3_FLAG], true)).toBe("v3");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "v3" }, [], true)).toBe("v3");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "v5" }, [CORE_V3_FLAG])).toBe("v3");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "v3" }, [CORE_V5_FRONTEND_FLAG], true)).toBe("v3");
    // v5 asked for explicitly beats a packaged default of false; an unknown spelling falls through to the default.
    expect(frontendCore({}, [CORE_V5_FRONTEND_FLAG], false)).toBe("v5");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "V3" }, [], true)).toBe("v5");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "" }, [], true)).toBe("v5");
    expect(frontendCore({ BOTLING_FRONTEND_CORE: "V5" })).toBe("v3");
    // `--core-v5` (the Pilot UI) is not this window's flag.
    expect(frontendCore({}, ["--core-v5"])).toBe("v3");
  });

  it("reads the packaged default only when it is exactly true, failing closed to botlingd", () => {
    const dir = tempDir();
    const at = (name: string, content: string | null) => {
      const root = join(dir, name);
      mkdirSync(root, { recursive: true });
      if (content !== null) writeFileSync(join(root, "package.json"), content);
      return root;
    };
    const logs: string[] = [];
    const log = (entry: string) => logs.push(entry);
    expect(frontendCoreDefault(at("on", JSON.stringify({ name: "x", [FRONTEND_DEFAULT_FIELD]: true })), log)).toBe(true);
    expect(frontendCoreDefault(at("off", JSON.stringify({ [FRONTEND_DEFAULT_FIELD]: false })), log)).toBe(false);
    expect(frontendCoreDefault(at("text", JSON.stringify({ [FRONTEND_DEFAULT_FIELD]: "true" })), log)).toBe(false);
    expect(frontendCoreDefault(at("none", JSON.stringify({ name: "x" })), log)).toBe(false);
    expect(frontendCoreDefault(at("proto", `{"__proto__": {"${FRONTEND_DEFAULT_FIELD}": true}}`), log)).toBe(false);
    expect(frontendCoreDefault(at("array", "[true]"), log)).toBe(false);
    expect(logs).toEqual([]);
    expect(frontendCoreDefault(at("missing", null), log)).toBe(false);
    expect(logs).toEqual([]);
    expect(frontendCoreDefault(at("broken", "{"), log)).toBe(false);
    expect(frontendCoreDefault(at("huge", JSON.stringify({ [FRONTEND_DEFAULT_FIELD]: true, pad: "x".repeat(1024 * 1024) })), log)).toBe(false);
    expect(logs).toHaveLength(2);
  });

  it("keeps botlingFrontendCoreDefault false in the repo's package.json", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")) as Record<string, unknown>;
    expect(pkg[FRONTEND_DEFAULT_FIELD]).toBe(false);
    expect(frontendCoreDefault(join(__dirname, "../.."))).toBe(false);
  });

  it("gives the window the data folder of the core main picked (and still never botlingd's to Core v5)", () => {
    const options = { env: {}, packaged: true, appData: () => "/Users/u/Library/Application Support", root: "/repo/desktop" };
    expect(frontendDataDir(options)).toBe("/Users/u/Library/Application Support/Botling 3");
    expect(frontendDataDir({ ...options, core: "v5" })).toBe("/Users/u/Library/Application Support/Botling 3 (Core v5)");
    expect(frontendDataDir({ ...options, env: { BOTLING_FRONTEND_CORE: "v5" }, core: "v3" })).toBe("/Users/u/Library/Application Support/Botling 3");
    expect(() => frontendDataDir({ ...options, env: { BOTLING_DATA_DIR: "/d/b3", BOTLING_FRONTEND_V5_DATA_DIR: "/d/b3" }, core: "v5" })).toThrow(/botlingd's data folder/);
  });
});

function installedStyleFixture() {
  const { dir, scan } = fixture();
  const profile = tempDir();
  const name = "installed-style";
  const view = `${name}.panel`;
  const path = join(profile, "plugins", name);
  write(join(path, "package.json"), JSON.stringify({
    name, version: "1", ccb: { web: "web.js", styles: ["theme.css"], permissions: ["routines"],
      contributes: { views: [{ id: view, title: "Preview", where: "mainTab" }] } },
  }));
  write(join(path, "web.js"), "export const x = 1;");
  write(join(path, "theme.css"), "body{}");
  mkdirSync(join(profile, "v5-adapter"));
  const installed = new InstalledPlugins(profile, () => new Set());
  const active = { local: true };
  const compat = new PluginCompat({ dir, builtins: scan, installed, local: () => active.local, audit: () => undefined });
  const approve = () => expect(installed.decide({ type: "plugin.grant", plugin: name, ...installed.asks(name)! })).toMatchObject({ ok: true });
  return { name, view, path, installed, compat, active, approve };
}

it("allows an installed web-only plugin's styles only while locally approved, with no routines privilege", () => {
  const f = installedStyleFixture();
  expect(f.compat.serves(f.name)).toBe(false);
  expect(f.compat.file(f.name, "theme.css")).toBeNull();
  f.approve();
  expect(f.compat.serves(f.name)).toBe(true);
  expect(f.compat.route({ type: "plugins.call", name: f.name, method: "list", params: { botId: "b" }, from: "frame" })).toBeNull();
  f.active.local = false;
  expect(f.compat.overlay().installed).toBeUndefined();
  expect(f.compat.serves(f.name)).toBe(false);
  expect(f.compat.panel(f.name, f.view)).toBeNull();
});

it.each(["symlink", "directory", "FIFO"] as const)("keeps the checked stylesheet bytes and refuses a replacement %s", (kind) => {
  const f = installedStyleFixture();
  f.approve();
  const checked = f.compat.file(f.name, "theme.css");
  const asset = join(f.path, "theme.css");
  rmSync(asset);
  if (kind === "symlink") symlinkSync(join(f.path, "web.js"), asset);
  else if (kind === "directory") mkdirSync(asset);
  else execFileSync("mkfifo", [asset]);
  expect(checked).toEqual({ type: "text/css; charset=utf-8", data: Buffer.from("body{}").toString("base64") });
  // Model the replacement between the approval's package check and the descriptor read.
  const approval = vi.spyOn(f.installed, "approved").mockReturnValue(true);
  try { expect(f.compat.file(f.name, "theme.css")).toBeNull(); } finally { approval.mockRestore(); }
});

it.each(["before", "after"] as const)("rechecks web source approval %s reading", (when) => {
  const f = installedStyleFixture();
  f.approve();
  const hash = f.installed.approvedHash(f.name);
  expect(hash).toBeDefined();
  const approval = vi.spyOn(f.installed, "approvedHash").mockReturnValue(undefined).mockReturnValueOnce(hash);
  if (when === "after") approval.mockReturnValueOnce(hash);
  try { expect(f.compat.panel(f.name, f.view)).toMatchObject({ ok: false }); } finally { approval.mockRestore(); }
});

it("refuses stylesheet bytes when approval changes during the checked read", () => {
  const f = installedStyleFixture();
  f.approve();
  const approval = vi.spyOn(f.installed, "approved").mockReturnValue(false).mockReturnValueOnce(true);
  try { expect(f.compat.file(f.name, "theme.css")).toBeNull(); } finally { approval.mockRestore(); }
});
