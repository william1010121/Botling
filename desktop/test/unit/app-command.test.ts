import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "../helpers";
import { PushedCopies } from "../../src/core/plugins/overrides";
import { placeOverride } from "../../scripts/push-builtin-plugin.mjs";
import { appCommandScript, commandGuidePath } from "../../src/core/plugins/app-command";

const plugin = (root: string, name: string, commands: unknown, folder = name) => {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "package.json"), JSON.stringify({ name, version: "1.0.0", engines: { ccb: "^2.0.0" }, ccb: { contributes: { agentCommands: commands } } }));
  for (const command of commands as { script: string }[]) if (!command.script.includes("..")) { mkdirSync(dirname(join(root, folder, command.script)), { recursive: true }); writeFileSync(join(root, folder, command.script), ""); }
};
const RENDER = [{ id: "botling.report.build", script: "build-report.cjs", flag: "--build-report" }];

describe("appCommandScript", () => {
  it("finds the script of the plugin that declares the flag", () => {
    const root = tempDir("app-command");
    plugin(root, "botling.other", [{ id: "botling.other.x", script: "x.cjs", flag: "--other" }]);
    plugin(root, "botling.report", [{ id: "botling.report.build", script: "build-report.cjs", flag: "--build-report" }]);
    expect(appCommandScript(root, "--build-report")).toBe(join(root, "botling.report", "build-report.cjs"));
    expect(appCommandScript(root, "--nothing")).toBeNull();
  });

  it("answers nothing for a missing folder, a script outside the plugin or a folder that is no plugin", () => {
    const root = tempDir("app-command-none");
    expect(appCommandScript(join(root, "missing"), "--build-report")).toBeNull();
    plugin(root, "botling.bad", [{ id: "botling.bad.x", script: "../escape.cjs", flag: "--build-report" }]);
    mkdirSync(join(root, "not-a-plugin"));
    plugin(root, "botling.report", RENDER);
    const script = join(root, "botling.report", RENDER[0].script);
    const external = join(tempDir("app-command-external"), "build-report.cjs");
    renameSync(script, external);
    symlinkSync(external, script);
    expect(appCommandScript(root, "--build-report")).toBeNull();
  });

  it("uses only a stamped copy of the shipped command and falls back for invalid bytes or links", () => {
    const shipped = tempDir("app-command-shipped"), data = tempDir("app-command-data");
    const root = join(data, "builtin-overrides");
    const overrides = new PushedCopies(root, undefined, () => true);
    plugin(shipped, "botling.report", RENDER);
    const built = join(data, "built"), script = "dist/build-report.cjs";
    plugin(built, "botling.report", [{ ...RENDER[0], script }]);
    plugin(root, "botling.report", [{ ...RENDER[0], script }]);
    const resolve = () => appCommandScript(shipped, "--build-report", overrides);
    const fallback = join(shipped, "botling.report", "build-report.cjs");
    expect(resolve()).toBe(fallback);

    const push = () => placeOverride({ built: join(built, "botling.report"), name: "botling.report", root });
    const pushed = join(root, push().dir, script);
    // The push script inherits the umask for the root and closes the stamp and payload itself.
    if (process.platform !== "win32") chmodSync(root, 0o775);
    expect(resolve()).toBe(pushed);
    writeFileSync(pushed, "changed");
    expect(resolve()).toBe(fallback);

    push();
    rmSync(pushed);
    symlinkSync(fallback, pushed);
    expect(resolve()).toBe(fallback);

    // Even a fully valid push is ignored if the overrides root itself is a link.
    rmSync(pushed);
    push();
    const external = join(data, "external");
    renameSync(root, external);
    symlinkSync(external, root, "dir");
    expect(resolve()).toBe(fallback);
  });

  it("does not take a new flag or a different command id from a pushed manifest", () => {
    const shipped = tempDir("app-command-shipped"), built = tempDir("app-command-built"), root = tempDir("app-command-overrides");
    plugin(shipped, "botling.report", RENDER);
    plugin(built, "botling.report", [
      { id: "botling.report.new", script: "dist/new.cjs", flag: "--build-report" },
      { id: "botling.report.other", script: "dist/other.cjs", flag: "--other" },
    ]);
    placeOverride({ built: join(built, "botling.report"), name: "botling.report", root });
    const overrides = new PushedCopies(root, undefined, () => true);
    expect(appCommandScript(shipped, "--build-report", overrides)).toBe(join(shipped, "botling.report", "build-report.cjs"));
    expect(appCommandScript(shipped, "--other", overrides)).toBeNull();
  });
});

describe("commandGuidePath", () => {
  const DOCS = "skills/report/guide.md";
  const withGuide = (root: string, text: string, folder = "botling.report") => {
    plugin(root, "botling.report", [{ ...RENDER[0], docs: DOCS }], folder);
    mkdirSync(dirname(join(root, folder, DOCS)), { recursive: true });
    writeFileSync(join(root, folder, DOCS), text);
  };

  it("points the same guide path at the validated push, with the shipped guide as fallback", () => {
    const shipped = tempDir("guide-shipped"), built = tempDir("guide-built"), data = tempDir("guide-data");
    const root = join(data, "builtin-overrides"), guides = join(data, "plugin-guides");
    withGuide(shipped, "shipped rules");
    const command = { plugin: "botling.report", folder: join(shipped, "botling.report"), flag: "--build-report", docs: join(shipped, "botling.report", DOCS) };
    const overrides = new PushedCopies(root, undefined, () => true);
    const path = commandGuidePath(command, guides, overrides);
    expect(path).toBe(join(guides, "botling.report", DOCS));
    expect(readFileSync(path, "utf8")).toBe("shipped rules");

    withGuide(built, "pushed rules");
    const pushed = placeOverride({ built: join(built, "botling.report"), name: "botling.report", root });
    expect(commandGuidePath(command, guides, overrides)).toBe(path);
    expect(readFileSync(path, "utf8")).toBe("pushed rules");
    expect(readlinkSync(join(guides, "botling.report"))).toBe(join(root, pushed.dir));

    rmSync(join(built, "botling.report", DOCS));
    placeOverride({ built: join(built, "botling.report"), name: "botling.report", root });
    expect(commandGuidePath(command, guides, overrides)).toBe(path);
    expect(readFileSync(path, "utf8")).toBe("shipped rules");
    expect(appCommandScript(shipped, "--build-report", overrides)).toBe(join(command.folder, "build-report.cjs"));
  });

  it("falls back to the target itself when something that is not a link is in the way", () => {
    const shipped = tempDir("guide-shipped-3"), data = tempDir("guide-data-3");
    withGuide(shipped, "shipped rules");
    mkdirSync(join(data, "plugin-guides", "botling.report"), { recursive: true });
    const command = { plugin: "botling.report", folder: join(shipped, "botling.report"), flag: "--build-report", docs: join(shipped, "botling.report", DOCS) };
    expect(commandGuidePath(command, join(data, "plugin-guides"), null)).toBe(command.docs);
  });
});
