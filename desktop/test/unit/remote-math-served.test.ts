// The formula files of the Remote v1 page: what web-remote/build.mjs writes, and that the relay serves each with its
// type, under a policy that lets the page's own fonts load and nothing else new.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../../../relay/src/config";
import { startRelay, type RelayServer } from "../../../relay/src/server";
// @ts-expect-error an untyped build script
import { buildWebRemote } from "../../web-remote/build.mjs";

const dir = mkdtempSync(join(tmpdir(), "remote-math-"));
let relay: RelayServer;

beforeAll(async () => {
  await buildWebRemote({ outdir: dir });
  relay = await startRelay({ ...DEFAULT_CONFIG, port: 0, rooms: [], staticDir: dir });
}, 120_000);
afterAll(async () => { await relay?.close(); rmSync(dir, { recursive: true, force: true }); });

const get = (path: string) => fetch(`http://127.0.0.1:${relay.port}/${path}`);

describe("remote page formula files", () => {
  it("keeps KaTeX out of the page's script, with woff2 fonts only", () => {
    expect(readFileSync(join(dir, "app.js"), "utf8")).not.toContain("ParseError");
    const fonts = readdirSync(join(dir, "fonts"));
    expect(fonts).toHaveLength(20);
    expect(fonts.every((name) => name.endsWith(".woff2"))).toBe(true);
    const sheet = readFileSync(join(dir, "katex.css"), "utf8");
    const asked = [...sheet.matchAll(/url\(([^)]*)\)/g)].map((match) => match[1]);
    expect(asked.sort()).toEqual(fonts.map((name) => `fonts/${name}`).sort());
    expect(sheet).toContain("font-display:swap");
    expect(sheet).not.toContain("font-display:block");
  });

  it("is served with its types, and the policy adds only the page's own fonts", async () => {
    const fonts = readdirSync(join(dir, "fonts")).map((name) => `fonts/${name}`);
    for (const [path, type] of [["katex.js", "text/javascript; charset=utf-8"], ["katex.css", "text/css; charset=utf-8"], ...fonts.map((path) => [path, "font/woff2"])]) {
      const response = await get(path!);
      expect([path, response.status, response.headers.get("content-type")]).toEqual([path, 200, type]);
    }
    const policy = (await get("")).headers.get("content-security-policy")!;
    expect(policy).toContain("font-src 'self';");
    expect(policy).toContain("style-src 'self';");
    expect(policy).toContain("script-src 'self';");
    expect(policy).not.toContain("unsafe");
    for (const path of ["fonts/KaTeX_Main-Regular.ttf", "fonts/other.woff2", "fonts/KaTeX_x/y.woff2", "fonts/..%2Fapp.js"]) expect((await get(path)).status, path).toBe(404);
  });

  it("serves no other file of the fonts folder, though it is there", async () => {
    const decoys = ["other.woff2", "KaTeX_Decoy.woff2.bak", "KaTeX_Decoy.ttf", "secret.txt"].map((name) => `fonts/${name}`);
    for (const path of decoys) writeFileSync(join(dir, path), "decoy");
    try {
      for (const path of decoys) expect((await get(path)).status, path).toBe(404);
    } finally {
      for (const path of decoys) rmSync(join(dir, path));
    }
  });

  it("is named to the service worker apart from the page's files", () => {
    const worker = readFileSync(join(dir, "sw.js"), "utf8");
    const files = Object.keys(JSON.parse(/const FILES = (.*);/.exec(worker)![1]!));
    const lazy = Object.keys(JSON.parse(/const LAZY = (.*);/.exec(worker)![1]!));
    expect(files.filter((name) => /katex|fonts/.test(name))).toEqual([]);
    expect(lazy).toHaveLength(22);
    expect(lazy).toContain("fonts/KaTeX_Main-Regular.woff2");
  });
});
