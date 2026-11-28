import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Botlingd } from "../../src/server/botlingd";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { folderHash, OFFICIAL } from "../../src/core/plugins/catalog";
import { runReportCommand } from "../../src/main-v3/report-cli";
import { botlingdEnv, BotlingdProcess, testRoot } from "../botlingd-harness";
import { Plugins, type PluginWorld } from "../../src/core/plugins";
import { desktop, until } from "../helpers";

it("dispatches only the approved installed report snapshot and never changes the grant", async () => {
  const root = testRoot("report");
  const data = join(root, "server"), builtIns = join(root, "shipped"), name = "botling.report";
  const env = { HOME: root, BOTLING_APP_DATA_DIR: root, BOTLING_SERVER_DATA_DIR: data, BOTLING_SERVER_SOCKET: join(root, "sock"), BOTLING_BUILTIN_PLUGINS: builtIns };
  const lib = join(data, "plugins", name);
  mkdirSync(lib, { recursive: true });
  mkdirSync(builtIns);
  writeFileSync(join(lib, "package.json"), JSON.stringify({ name, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { host: "host.mjs", contributes: { skills: "skills" } } }));
  const activated = join(root, "activated");
  const spec = join(root, "spec.json"), output = join(root, "artifacts", "page.html");
  mkdirSync(join(root, "artifacts"));
  // The installed fixture writes only its fixed marker. Echo argv to observe exactly what crossed the host.
  writeFileSync(join(lib, "host.mjs"), `
    import { existsSync, writeFileSync } from "node:fs";
    const output = ${JSON.stringify(output)};
    export function activate() { writeFileSync(${JSON.stringify(activated)}, String(process.pid)); }
    export function runCli(args, io) {
      const check = args[0] === "--check" && args[1] === ${JSON.stringify(spec)};
      const write = args[0] === ${JSON.stringify(spec)} && args[1] === output;
      const ok = check || (write && (!existsSync(output) || args.includes("--force")));
      if (ok && write) writeFileSync(output, "Fixture");
      if (!ok) io.stderr("fixture rejected argv");
      io.stdout(JSON.stringify({ ok, args, htmlPath: ok && write ? output : null }) + String.fromCharCode(10));
      return ok ? 0 : 1;
    }
  `);
  const app = join(root, "Botling");
  const entry = join(root, "out", "main-v3", "main.cjs");
  mkdirSync(join(root, "out", "main-v3"), { recursive: true });
  copyFileSync(join(desktop, "out/main-v3/main.cjs"), entry);
  // Linux's headless fixture supplies Electron.app and uses the built main entry over a real socket.
  writeFileSync(app, `#!${process.execPath}
const Module = require("node:module");
const load = Module._load;
Module._load = function(id, ...args) { return id === "electron" ? { app: {isPackaged:false, isReady:()=>false, setActivationPolicy() {}} } : load.call(this, id, ...args); };
require(${JSON.stringify(entry)});
`, { mode: 0o700 });
  const skill = join(lib, "skills", "report");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: report\ndescription: Check the report.\n---\n" + JSON.stringify(app) + " --render-report --check spec.json\n");
  writeFileSync(join(skill, "report-blocks.md"), "Report fixture guide.");
  const revision = folderHash(lib);
  const state = { disabled: [] as string[], revisions: { [name]: revision }, installed: { [name]: `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${"a".repeat(40)}/${name}` } };
  const stateFile = join(data, "plugins.json");
  writeFileSync(stateFile, JSON.stringify(state));
  const call = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const streams: string[] = [];
    const code = await runReportCommand(args, builtIns, env, {
      stdout: text => { streams.push("stdout"); stdout += text; },
      stderr: text => { streams.push("stderr"); stderr += text; },
    }, join(desktop, "out"));
    expect(stdout.trim().split("\n")).toHaveLength(1);
    return { code, result: JSON.parse(stdout), stderr, streams };
  };
  const rowKey = "plugin:botling.report";
  const readRow = () => {
    const db = new DatabaseSync(join(data, "server.db"), { readOnly: true });
    try { return JSON.parse(String(db.prepare("SELECT body FROM rows WHERE key = ? AND deleted = 0").get(rowKey)?.body)); }
    finally { db.close(); }
  };
  let daemon: BotlingdProcess | null = null;
  const start = async () => { daemon = new BotlingdProcess(data, env); await daemon.ready(); };
  const stop = async () => { await daemon?.stop(); daemon = null; };
  try {
    await start();
    expect(readRow().grants).toEqual({});
    expect((await call("--check", spec)).code).toBe(1);
    expect(readRow().grants).toEqual({});
    await stop();
    const db = new DatabaseSync(join(data, "server.db"));
    try {
      db.prepare("DELETE FROM meta WHERE key = 'plugin.trust.v1'").run();
      expect((await call("--check", spec)).code).toBe(1);
      expect(readRow().grants).toEqual({});
      expect(db.prepare("SELECT 1 FROM meta WHERE key = 'plugin.trust.v1'").get()).toBeUndefined();
      // Model an already explicitly approved profile before starting the server.
      const row = readRow();
      row.grants[revision] = { grantedBy: "user", at: 1, tier: "write", reads: [], requests: [] };
      db.prepare("UPDATE rows SET body = ? WHERE key = ? AND deleted = 0").run(JSON.stringify(row), rowKey);
    } finally { db.close(); }
    const beforeCold = readRow().grants;
    for (const invalid of [null, {}, [42], "disabled"]) {
      const raw = JSON.stringify({ ...state, disabled: invalid });
      writeFileSync(stateFile, raw);
      rmSync(activated, {force:true});
      expect((await call("--check", spec)).code).toBe(1);
      expect(existsSync(activated)).toBe(false);
      expect(readFileSync(stateFile, "utf8")).toBe(raw);
      expect(readRow().grants).toEqual(beforeCold);
    }
    writeFileSync(stateFile, JSON.stringify({ ...state, disabled: undefined }));
    expect(await call("--check", spec)).toMatchObject({ code: 0, result: { ok: true } });
    expect(readRow().grants).toEqual(beforeCold);
    expect(existsSync(join(data, "core.lock"))).toBe(false);
    const file = join(data, "server.db");
    const wal = new DatabaseSync(file);
    try {
      wal.exec("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE)");
      const revoked = { ...readRow(), grants: {} };
      wal.prepare("UPDATE rows SET body = ? WHERE key = ?").run(JSON.stringify(revoked), rowKey);
      const uri = pathToFileURL(file);
      uri.searchParams.set("immutable", "1");
      const stale = new DatabaseSync(uri.href, { readOnly: true });
      try { expect(JSON.parse(String(stale.prepare("SELECT body FROM rows WHERE key = ?").get(rowKey)?.body)).grants).toEqual(beforeCold); }
      finally { stale.close(); }
      rmSync(activated);
      const journal = readFileSync(file + "-wal");
      expect(await call(spec, output)).toMatchObject({ code: 1, stderr: expect.stringContaining("Start Botling normally") });
      expect(existsSync(activated)).toBe(false);
      expect(existsSync(output)).toBe(false);
      expect(existsSync(join(data, "core.lock"))).toBe(false);
      expect(readFileSync(file + "-wal").equals(journal)).toBe(true);
      expect(readRow().grants).toEqual({});
      wal.prepare("UPDATE rows SET body = ? WHERE key = ?").run(JSON.stringify({ ...revoked, grants: beforeCold }), rowKey);
    } finally { wal.close(); }
    const inProcess = await Botlingd.start({ env: botlingdEnv(data, env), outDir: join(desktop, "out") });
    try {
      await inProcess.core.plugins.hostFor(name).whenLoaded(name, 5000);
      const wiring = inProcess.core.agentWiring();
      const placed = wiring.dirs.find(dir => existsSync(join(dir, "skills/report/report-blocks.md")));
      expect(placed).toBeTruthy();
      const command = readFileSync(join(placed!, "skills/report/SKILL.md"), "utf8").trim().split("\n").at(-1)!;
      const match = /^"([^"]+)" (--render-report --check spec\.json)$/.exec(command);
      expect(match?.[1]).toBe(app);
      const run = await promisify(execFile)(match![1]!, match![2]!.split(" "), {cwd:root, env:botlingdEnv(data, env)});
      expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, args: ["--check", spec] });
      expect(inProcess.core.plugins.agentCommands().some(c => c.plugin === name)).toBe(false);
      const good = readFileSync(stateFile, "utf8");
      for (const field of ["installed", "revisions"]) {
        const missing = JSON.stringify({ ...JSON.parse(good), [field]: {} });
        writeFileSync(stateFile, missing);
        const shouldNotExist = join(root, "artifacts", field + ".html");
        expect((await call(spec, shouldNotExist)).code).toBe(1);
        expect(existsSync(shouldNotExist)).toBe(false);
        expect(inProcess.core.agentWiring().dirs).not.toContain(placed);
        expect(readFileSync(stateFile, "utf8")).toBe(missing);
        expect(readRow().grants).toEqual(beforeCold);
        writeFileSync(stateFile, good);
      }
    } finally { await inProcess.stop(); }
    const override = join(root, "plugin-overrides", name);
    mkdirSync(override, { recursive: true });
    writeFileSync(join(override, "package.json"), JSON.stringify({name, ccb: {contributes: {agentCommands: [{flag: "--render-report", script: "report.cjs"}]}}}));
    writeFileSync(join(override, "report.cjs"), "throw Error('stray override ran')");
    await start();
    const grants = readRow().grants;
    // Simulate the startup window before listen: the same profile is already locked by the real daemon.
    env.BOTLING_SERVER_SOCKET = join(root, "not-ready.sock");
    expect(await call(spec, output)).toMatchObject({ code: 1, stderr: expect.stringContaining("Start Botling normally") });
    expect(existsSync(join(data, "core.lock"))).toBe(true);
    env.BOTLING_SERVER_SOCKET = join(root, "sock");
    const input = relative(process.cwd(), spec);
    expect(await call("--check", input)).toMatchObject({ code: 0, result: { ok: true }, stderr: "", streams: ["stdout"] });
    expect(await call(input, relative(process.cwd(), output))).toMatchObject({ code: 0, result: { htmlPath: output } });
    expect(readFileSync(output, "utf8")).toContain("Fixture");
    expect((await call(input, output)).code).toBe(1);
    expect(await call(input, output, "--slides", "--force")).toMatchObject({ code: 0, result: { args: [spec, output, "--slides", "--force"] } });
    expect((await call(input, join(root, "escape.html"))).code).toBe(1);
    expect(existsSync(join(root, "escape.html"))).toBe(false);
    expect(await call(input, "--bad")).toMatchObject({ code: 1, stderr: "fixture rejected argv", streams: ["stderr", "stdout"], result: { args: [spec, "--bad"] } });
    const malformed = JSON.stringify({ ...state, disabled: [true] });
    writeFileSync(stateFile, malformed);
    expect((await call("--check", input)).code).toBe(1);
    expect(readFileSync(stateFile, "utf8")).toBe(malformed);
    writeFileSync(stateFile, JSON.stringify(state));
    const snap = join(data, "plugin-snapshots", revision);
    writeFileSync(join(snap, "unexpected"), "fixture");
    expect((await call("--check", input)).code).toBe(1);
    expect(readRow().grants).toEqual(grants);
    await stop();
    state.disabled.push(name);
    writeFileSync(stateFile, JSON.stringify(state));
    await start();
    expect((await call("--check", spec)).code).toBe(1);
    expect(readRow().grants).toEqual(grants);
  } finally { await stop(); rmSync(root, { recursive: true, force: true }); }
}, 90_000);

it("moves the offered guide with the running official snapshot and removes it when unavailable", async () => {
  const root = testRoot("report-guide");
  const name = "botling.report", folder = join(root, "plugins", name);
  const skills = join(folder, "skills", "report");
  mkdirSync(skills, { recursive: true });
  writeFileSync(join(skills, "SKILL.md"), "report");
  writeFileSync(join(skills, "report-blocks.md"), "first");
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version:"1.0.0", engines: {ccb:"^2.0.0"}, ccb: {host:"host.mjs", contributes:{skills:"skills"}} }));
  writeFileSync(join(folder, "host.mjs"), "export function activate(){}; export function runCli(){return 0}");
  const plugins = new Plugins({ dataDir: root, node: {command: process.execPath}, separateHosts: true, approvedReportRevision: () => folderHash(folder),
    hostScript: join(desktop, "out/host/host.mjs"), sealer: null, mayRunServerPart: () => true,
    world: { appSettings: () => ({}), log: () => {}, changed: () => {} } as unknown as PluginWorld });
  const source = `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${"a".repeat(40)}/${name}`;
  const roots = () => plugins.registry.skillRoots().filter(r => r.plugin === name).map(r => r.root);
  let revision = folderHash(folder);
  try {
    plugins.registry.noteInstalled(name, source, revision);
    await plugins.start();
    await plugins.hostFor(name).whenLoaded(name, 5000);
    expect(roots()).toEqual([join(root, "plugin-snapshots", revision, "skills")]);
    writeFileSync(join(skills, "report-blocks.md"), "second");
    expect(roots()).toEqual([]);
    revision = folderHash(folder);
    plugins.registry.noteInstalled(name, source, revision);
    const expected = join(root, "plugin-snapshots", revision, "skills");
    await until(() => roots()[0] === expected, { what: "new report skill snapshot" });
    expect(readFileSync(join(expected, "report/report-blocks.md"), "utf8")).toBe("second");
    plugins.registry.setEnabled(name, false);
    expect(roots()).toEqual([]);
    rmSync(join(skills, "report-blocks.md"));
    plugins.registry.noteInstalled(name, source, folderHash(folder));
    plugins.registry.setEnabled(name, true);
    await plugins.hostFor(name).whenLoaded(name, 5000);
    expect(roots()).toEqual([]);
  } finally { await plugins.shutdown(); rmSync(root, {recursive:true, force:true}); }
});
