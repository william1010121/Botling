// The built core no longer polls the component library (1.x: every 1.5 s) or bots' memory files (every
// 5 s): both are watched. With the slow look set far off, a change on disk still reaches the page at once.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, until, sleep } from "../helpers";
import { CoreHarness } from "../core-harness";
import type { PluginsView } from "../../src/contract";
import { CoreWatch } from "../../src/core/server/watch";
import { writeSettings } from "../../src/core/settings";
import { Layout } from "../../src/core/store/workspace";
import { placeOverride } from "../../scripts/push-builtin-plugin.mjs";
import { saveProjectRow } from "../../src/core/projects";
import { writeLibrary } from "../fixtures/components";

const harnesses: CoreHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) if (harness.child.exitCode === null && harness.child.signalCode === null) await harness.kill("SIGKILL");
});
const PROJECT = "6A0B0000-0000-4000-8000-0000000000C1";
// Ten minutes: no slow look happens during a test.
const FAR = "600000";

describe("the core watches instead of polling", () => {
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))("a first push and a second push reach the running core without the scan clock (%i)", async () => {
    const dataDir = tempDir("core-watch-overrides");
    const builtIns = tempDir("core-watch-shipped");
    const name = "botling.catchup";
    const overrides = join(dataDir, "builtin-overrides");
    const plugin = (root: string, version: string) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, engines: { ccb: "^2.0.0" }, ccb: {} }));
      return dir;
    };

    plugin(builtIns, "1.0.0");
    writeSettings(Layout.settings(dataDir), { developerMode: true });
    const c = new CoreHarness(dataDir, {
      BOTLING_BUILTIN_PLUGINS: builtIns,
      BOTLING_ROUTINE_TICK_MS: "0",
      BOTLING_COMPONENT_SCAN_MS: FAR,
      BOTLING_WAITING_SCAN_MS: "0",
    });
    harnesses.push(c);
    const before: PluginsView = await c.call({ type: "plugins.list" });
    expect(before.plugins.find((entry) => entry.name === name)?.version).toBe("1.0.0");

    for (const version of ["1.0.0", "1.1.0"]) {
      const built = plugin(tempDir("core-watch-rebuilt"), version);
      placeOverride({ built, name, root: overrides });
      await until(() => c.events.find(({ event }) => event.type === "plugins.updated" && event.plugins.plugins.some(
        (entry) => entry.name === name && entry.version.startsWith(`${version}+push.`),
      )), { timeout: 5_000, what: `plugins.updated for ${name} ${version}+push` });
    }
  }, 20_000);

  it("watches for the override directory before it exists and recursively once it exists", () => {
    const dataDir = tempDir("core-watch-override-targets");
    const path = join(dataDir, "builtin-overrides");
    const watch = new CoreWatch({ options: { dataDir } } as ConstructorParameters<typeof CoreWatch>[0]);
    expect(watch.libraryTargets()).toContainEqual({ path, file: true });
    expect(watch.libraryTargets()).not.toContainEqual({ path, recursive: true });
    mkdirSync(path);
    expect(watch.libraryTargets()).toEqual(expect.arrayContaining([{ path, file: true }, { path, recursive: true }]));
  });

  it("a component added on disk reaches the page without the library clock", async () => {
    const dir = tempDir("core-watch-components");
    writeLibrary(dir);
    const c = new CoreHarness(dir, { BOTLING_ROUTINE_TICK_MS: "0", BOTLING_COMPONENT_SCAN_MS: FAR, BOTLING_WAITING_SCAN_MS: "0" });
    harnesses.push(c);
    await c.call({ type: "chat.snapshot" });
    await sleep(500);
    expect(c.of("components.updated")).toHaveLength(0);
    mkdirSync(join(dir, "plugins", "other", "components", "weather"), { recursive: true });
    writeFileSync(join(dir, "plugins", "other", "components", "weather", "template.html"), "<div>Sunny</div>");
    writeFileSync(join(dir, "plugins", "other", "components", "weather", "about.md"), "Weather card: today's weather.");
    const event = await until(() => c.of("components.updated").find((e) => "weather" in (e.event as any).components), { timeout: 5_000 });
    expect((event.event as any).components.weather).toMatchObject({ version: 0 });
  });

  it("a project's memory.md \"Waiting on you\" reaches the page without the waiting clock", async () => {
    const dir = tempDir("core-watch-waiting");
    const folder = join(tempDir("core-watch-proj"), "Site");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    writeFileSync(join(folder, ".bot", "memory.md"), "## Current status\n- Fine\n## Waiting on you\n");
    saveProjectRow(dir, { id: PROJECT, name: "Site", folder, avatar: "triangle" });
    const c = new CoreHarness(dir, { BOTLING_ROUTINE_TICK_MS: "0", BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: FAR });
    harnesses.push(c);
    expect((await c.call({ type: "waiting.list" })).items).toEqual([]);
    await sleep(500);
    writeFileSync(join(folder, ".bot", "memory.md"), "## Current status\n- Fine\n## Waiting on you\n- Which domain?\n");
    const event = await until(() => c.of("waiting.updated").at(-1), { timeout: 5_000 });
    expect((event.event as any).waiting.items).toEqual([{ botId: PROJECT, text: "Which domain?", messageId: null }]);
  });
});
