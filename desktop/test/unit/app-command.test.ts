import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../helpers";
import { PushedCopies } from "../../src/core/plugins/overrides";
import { placeOverride } from "../../scripts/push-builtin-plugin.mjs";
import { appCommandFolder, commandGuidePath } from "../../src/core/plugins/app-command";

const plugin = (root: string, name: string, commands: unknown, folder = name) => {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "package.json"), JSON.stringify({ name, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { contributes: { agentCommands: commands } } }));
  for (const command of commands as { script: string }[]) if (!command.script.includes("..")) { mkdirSync(dirname(join(root, folder, command.script)), { recursive: true }); writeFileSync(join(root, folder, command.script), ""); }
};
const NAME = "acme.pages", FLAG = "--make-page";
const MAKE = [{ id: "acme.pages.make", script: "make-page.cjs", flag: FLAG }];

describe("appCommandFolder", () => {
  it("uses only a stamped copy of the shipped command and falls back for invalid bytes or links", () => {
    const shipped = tempDir("app-command-shipped"), data = tempDir("app-command-data");
    const root = join(data, "builtin-overrides");
    const overrides = new PushedCopies(root, undefined, () => true);
    plugin(shipped, NAME, MAKE);
    const built = join(data, "built"), script = "dist/make-page.cjs";
    plugin(built, NAME, [{ ...MAKE[0], script }]);
    plugin(root, NAME, [{ ...MAKE[0], script }]);
    const fallback = join(shipped, NAME);
    const resolve = () => appCommandFolder(fallback, NAME, FLAG, overrides);
    expect(resolve()).toBe(fallback);

    const push = () => placeOverride({ built: join(built, NAME), name: NAME, root });
    const folder = join(root, push().dir);
    const pushed = join(folder, script);
    // The push script inherits the umask for the root and closes the stamp and payload itself.
    if (process.platform !== "win32") chmodSync(root, 0o775);
    expect(resolve()).toBe(folder);
    writeFileSync(pushed, "changed");
    expect(resolve()).toBe(fallback);

    const again = join(root, push().dir);
    rmSync(join(again, script));
    symlinkSync(join(fallback, MAKE[0].script), join(again, script));
    expect(resolve()).toBe(fallback);

    // Even a fully valid push is ignored if the overrides root itself is a link.
    rmSync(join(again, script));
    push();
    const external = join(data, "external");
    renameSync(root, external);
    symlinkSync(external, root, "dir");
    expect(resolve()).toBe(fallback);
  });

  it("does not take a different command id from a pushed manifest", () => {
    const shipped = tempDir("app-command-shipped"), built = tempDir("app-command-built"), root = tempDir("app-command-overrides");
    plugin(shipped, NAME, MAKE);
    plugin(built, NAME, [{ id: "acme.pages.new", script: "dist/new.cjs", flag: FLAG }]);
    placeOverride({ built: join(built, NAME), name: NAME, root });
    const overrides = new PushedCopies(root, undefined, () => true);
    expect(appCommandFolder(join(shipped, NAME), NAME, FLAG, overrides)).toBe(join(shipped, NAME));
  });
});

describe("commandGuidePath", () => {
  const DOCS = "skills/pages/guide.md";
  const withGuide = (root: string, text: string, folder = NAME) => {
    plugin(root, NAME, [{ ...MAKE[0], docs: DOCS }], folder);
    mkdirSync(dirname(join(root, folder, DOCS)), { recursive: true });
    writeFileSync(join(root, folder, DOCS), text);
  };

  it("points the same guide path at the validated push, with the shipped guide as fallback", () => {
    const shipped = tempDir("guide-shipped"), built = tempDir("guide-built"), data = tempDir("guide-data");
    const root = join(data, "builtin-overrides"), guides = join(data, "plugin-guides");
    withGuide(shipped, "shipped rules");
    const command = { plugin: NAME, folder: join(shipped, NAME), flag: FLAG, docs: join(shipped, NAME, DOCS) };
    const overrides = new PushedCopies(root, undefined, () => true);
    const path = commandGuidePath(command, guides, overrides);
    expect(path).toBe(join(guides, NAME, DOCS));
    expect(readFileSync(path, "utf8")).toBe("shipped rules");

    withGuide(built, "pushed rules");
    const pushed = placeOverride({ built: join(built, NAME), name: NAME, root });
    expect(commandGuidePath(command, guides, overrides)).toBe(path);
    expect(readFileSync(path, "utf8")).toBe("pushed rules");
    expect(readlinkSync(join(guides, NAME))).toBe(join(root, pushed.dir));

    rmSync(join(built, NAME, DOCS));
    placeOverride({ built: join(built, NAME), name: NAME, root });
    expect(commandGuidePath(command, guides, overrides)).toBe(path);
    expect(readFileSync(path, "utf8")).toBe("shipped rules");
    expect(appCommandFolder(command.folder, NAME, FLAG, overrides)).toBe(command.folder);
  });

  it("falls back to the target itself when something that is not a link is in the way", () => {
    const shipped = tempDir("guide-shipped-3"), data = tempDir("guide-data-3");
    withGuide(shipped, "shipped rules");
    mkdirSync(join(data, "plugin-guides", NAME), { recursive: true });
    const command = { plugin: NAME, folder: join(shipped, NAME), flag: FLAG, docs: join(shipped, NAME, DOCS) };
    expect(commandGuidePath(command, join(data, "plugin-guides"), null)).toBe(command.docs);
  });
});
