import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { folderHash, OFFICIAL } from "../../src/core/plugins/catalog";
import { runReportCommand } from "../../src/main-v3/report-cli";
import { BotlingdProcess, testRoot } from "../botlingd-harness";
import { desktop } from "../helpers";

it("dispatches only the approved installed report snapshot and never changes the grant", async () => {
  const root = testRoot("report");
  const data = join(root, "server"), builtIns = join(root, "shipped"), name = "botling.report";
  const env = { HOME: root, BOTLING_APP_DATA_DIR: root, BOTLING_SERVER_DATA_DIR: data, BOTLING_SERVER_SOCKET: join(root, "sock"), BOTLING_BUILTIN_PLUGINS: builtIns };
  const lib = join(data, "plugins", name);
  mkdirSync(lib, { recursive: true });
  mkdirSync(builtIns);
  writeFileSync(join(lib, "package.json"), JSON.stringify({ name, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { host: "host.mjs" } }));
  writeFileSync(join(lib, "host.mjs"), 'import report from "./report.cjs"; export const runCli = report.runCli; export function activate() {}');
  copyFileSync(join(desktop, "out/builtin-plugins/botling.report/report.cjs"), join(lib, "report.cjs"));
  const revision = folderHash(lib);
  const state = { disabled: [] as string[], revisions: { [name]: revision }, installed: { [name]: `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${"a".repeat(40)}/${name}` } };
  const stateFile = join(data, "plugins.json");
  writeFileSync(stateFile, JSON.stringify(state));
  const spec = join(root, "spec.json"), output = join(root, "artifacts", "page.html");
  writeFileSync(spec, JSON.stringify({ version: 2, title: "Fixture", sections: [{ title: "Test", blocks: [{ type: "text", text: "hello" }] }] }));
  const call = async (...args: string[]) => {
    let stdout = "", stderr = "";
    const code = await runReportCommand(args, builtIns, env, { stdout: s => (stdout += s).length, stderr: s => (stderr += s).length });
    expect(stdout.trim().split("\n")).toHaveLength(1);
    return { code, result: JSON.parse(stdout), stderr };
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
    await start();
    const grants = readRow().grants;
    const input = relative(process.cwd(), spec);
    expect(await call("--check", input)).toMatchObject({ code: 0, result: { ok: true }, stderr: "" });
    expect(await call(input, relative(process.cwd(), output))).toMatchObject({ code: 0, result: { htmlPath: output } });
    expect(readFileSync(output, "utf8")).toContain("Fixture");
    expect((await call(input, output)).code).toBe(1);
    expect((await call(input, output, "--slides", "--force")).code).toBe(0);
    expect((await call(input, join(root, "escape.html"))).code).toBe(1);
    expect(existsSync(join(root, "escape.html"))).toBe(false);
    expect((await call(input, "--bad")).result.errors[0].message).toContain("Usage:");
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
