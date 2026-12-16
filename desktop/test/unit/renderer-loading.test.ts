import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { allowShellChatNavigation, preloadFiles, rendererFiles, rendererResponse } from "../../src/main/renderer-loading";
const chatUrl = "botling-chat://chat/chat.html";
const parentChat = `${chatUrl}?passiveChat=1`;
const shell = {}, child = {};
const canNavigate = (url: string, native: boolean, parent: object | null, initiator?: object | null) =>
  allowShellChatNavigation({ navigation: { url, frame: { parent }, initiator }, chatUrl, native, shell });

it("allows only the exact passive parent-chat URL or explicit panel query in a native shell", () => {
  expect(canNavigate(parentChat, true, shell, shell)).toBe(true);
  expect(canNavigate(`${chatUrl}?panel=plugin/view`, true, shell, shell)).toBe(true);
  for (const url of [chatUrl, `${parentChat}&nativeHost=1`, `${parentChat}#other`, `${chatUrl}?panel`, `${chatUrl}?x=panel=1`]) {
    expect(canNavigate(url, true, shell, shell), url).toBe(false);
  }
  expect(canNavigate(chatUrl, false, shell)).toBe(true);
  expect(canNavigate(`${chatUrl}?x=panel=1`, false, shell)).toBe(true);
  expect(canNavigate(`${chatUrl}/other`, false, shell)).toBe(false);
});

it.each([true, false])("derives the parent and initiator from the navigation event (native=%s)", native => {
  expect(canNavigate(parentChat, native, shell, null)).toBe(true);
  expect(canNavigate(parentChat, native, null, shell)).toBe(false);
  expect(canNavigate(parentChat, native, child, shell)).toBe(false);
  expect(canNavigate(parentChat, native, shell, child)).toBe(false);
});
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "botling-renderer-load-")); roots.push(root);
  const directory = join(root, "external"); mkdirSync(directory);
  for (const name of ["index.html", "renderer.js", "styles.css", "chat.html", "chat.js", "chat.css", "frame.css"])
    writeFileSync(join(directory, name), name);
  return { root, directory, argv: [`--botling-renderer-dir=${directory}`] };
}
it("packaged launches always keep their bundled files, even with a missing or invalid developer override", () => {
  const f = fixture();
  for (const argv of [[], f.argv, ["--botling-renderer-dir=relative"], ["--botling-renderer-dir=/absent"]])
    expect(rendererFiles(f.root, true, argv)).toEqual({ directory: join(f.root, "out/renderer"), development: false });
});
it("source launches opt into an absolute, complete build without moving the app origin", () => {
  const f = fixture();
  expect(rendererFiles(f.root, false, f.argv)).toEqual({ directory: f.directory, development: true });
  expect(rendererFiles(f.root, false, []).development).toBe(true);
  expect(() => rendererFiles(f.root, false, ["--botling-renderer-dir=relative"])).toThrow("absolute");
  rmSync(join(f.directory, "chat.js"));
  expect(() => rendererFiles(f.root, false, f.argv)).toThrow("npm run renderer:build");
});
it("successive development loads read changed bytes without caching and retain the existing CSP/type", async () => {
  const f = fixture(), file = join(f.directory, "renderer.js");
  const load = () => rendererResponse(new Response(readFileSync(file), {
    headers: { "Content-Type": "text/javascript", "Cache-Control": "max-age=3600" },
  }), true, "default-src 'none'; script-src 'self'");
  const before = load(); expect(await before.text()).toBe("renderer.js");
  writeFileSync(file, "updated shell");
  const after = load(); expect(await after.text()).toBe("updated shell");
  expect(after.headers.get("Cache-Control")).toBe("no-store");
  expect(after.headers.get("Content-Type")).toBe("text/javascript");
  expect(after.headers.get("Content-Security-Policy")).toBe("default-src 'none'; script-src 'self'");
  const packaged = rendererResponse(new Response("bundled", { headers: { "Cache-Control": "max-age=3600" } }), false);
  expect(packaged.headers.get("Cache-Control")).toBe("max-age=3600");
  expect(await packaged.text()).toBe("bundled");
});
function preloadFixture() {
  const root = mkdtempSync(join(tmpdir(), "botling-preload-load-")); roots.push(root);
  const directory = join(root, "dev-preload"); mkdirSync(directory);
  for (const name of ["preload.cjs", "editor-host.cjs"]) writeFileSync(join(directory, name), name);
  return { root, directory, argv: [`--botling-preload-dir=${directory}`] };
}
it("preloads come from the bundle unless a source launch names a complete developer preload build", () => {
  const f = preloadFixture();
  for (const argv of [[], f.argv]) expect(preloadFiles(f.root, true, argv)).toEqual({ directory: join(f.root, "out/preload") });
  expect(preloadFiles(f.root, false, [])).toEqual({ directory: join(f.root, "out/preload") });
  expect(preloadFiles(f.root, false, f.argv)).toEqual({ directory: f.directory });
  expect(() => preloadFiles(f.root, false, ["--botling-preload-dir=relative"])).toThrow("absolute");
  rmSync(join(f.directory, "editor-host.cjs"));
  expect(() => preloadFiles(f.root, false, f.argv)).toThrow("npm run preload:build");
});
