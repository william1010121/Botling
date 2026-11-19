// A bot switch asks `chat.snapshot` again: the core sends the component templates only when the library's version
// differs from the one the caller holds (`haveComponents`), and always says which version the list is.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, until } from "../helpers";
import { CoreHarness, MAIN } from "../core-harness";
import { writeLibrary } from "../fixtures/components";

const harnesses: CoreHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) if (harness.child.exitCode === null && harness.child.signalCode === null) await harness.kill("SIGKILL");
});

describe("chat.snapshot and the component list", () => {
  it("leaves the templates out when the caller holds this version, sends them again after the library changed", async () => {
    const dir = tempDir("switch-snapshot");
    writeLibrary(dir);
    const c = new CoreHarness(dir, { BOTLING_COMPONENT_SCAN_MS: "150", BOTLING_ROUTINE_TICK_MS: "0", BOTLING_PLAIN_SHELL: "1" });
    harnesses.push(c);
    const first = await c.call({ type: "chat.snapshot", botId: MAIN });
    expect(Object.keys(first.components).length).toBeGreaterThan(3);
    expect(first.componentsStamp).toEqual(expect.any(String));
    expect(first.componentsUnchanged).toBeUndefined();
    // No version given (an older caller, the phone): always the whole list.
    expect(Object.keys((await c.call({ type: "chat.snapshot", botId: MAIN })).components)).toEqual(Object.keys(first.components));
    const same = await c.call({ type: "chat.snapshot", botId: MAIN, haveComponents: first.componentsStamp });
    expect(same.components).toEqual({});
    expect(same.componentsUnchanged).toBe(true);
    expect(same.componentsStamp).toBe(first.componentsStamp);
    // Another version (a stamp of a former core, or a wrong one): the whole list.
    const other = await c.call({ type: "chat.snapshot", botId: MAIN, haveComponents: "0123456789abcdef01:0" });
    expect(Object.keys(other.components)).toEqual(Object.keys(first.components));
    // The version names the core run too: the library's own stamp alone (what a restarted core could give again), or another run's epoch with it, is not this version.
    expect(first.componentsStamp).toMatch(/^[^:]+:\d+$/);
    const [epoch, library] = first.componentsStamp!.split(":");
    for (const have of [library!, `0123456789abcdef01:${library}`, `${epoch}:${Number(library) + 1}`]) {
      const answer = await c.call({ type: "chat.snapshot", botId: MAIN, haveComponents: have });
      expect(answer.componentsUnchanged, have).toBeUndefined();
      expect(Object.keys(answer.components)).toEqual(Object.keys(first.components));
    }
    // A real change: the version moves and the list comes whole again, the new component in it.
    mkdirSync(join(dir, "plugins", "other", "components", "weather"), { recursive: true });
    writeFileSync(join(dir, "plugins", "other", "components", "weather", "template.html"), "<div>Sunny</div>");
    writeFileSync(join(dir, "plugins", "other", "components", "weather", "about.md"), "Weather card: today's weather.");
    await until(() => c.of("components.updated").length > 0, { timeout: 5_000 });
    const changed = await c.call({ type: "chat.snapshot", botId: MAIN, haveComponents: first.componentsStamp });
    expect(changed.componentsUnchanged).toBeUndefined();
    expect(changed.components.weather).toBeTruthy();
    expect(changed.componentsStamp).not.toBe(first.componentsStamp);
  });
});
