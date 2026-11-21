// Maintainer puts a shared-library component on another bot's list: components are discovered on demand via
// app_component_usage (no eager first-wake or diff catalog dump into chat turns), and giving a component updates
// `yours: true` immediately for that bot.
import { describe, expect, it } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import type { Bot } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { tempDir } from "../helpers";
import { writeLibrary } from "../fixtures/components";

const FLUX = "6AC64E3A-C7D7-4000-8000-000000000001";

describe("a component added to a bot's list", () => {
  it("does not eagerly dump a catalog note on wake or call-in, and reflects immediately in app_component_usage", async () => {
    const dir = tempDir("component-add-refresh");
    const folder = tempDir("component-add-refresh-flux");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    writeLibrary(dir);
    saveProjectRow(dir, { id: FLUX, name: "flux-k8s", folder, avatar: "cloud" });
    const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
      routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      const flux = ((core as any).bots as Map<string, Bot>).get(FLUX)! as any;
      flux.setComponentList(["status"]);
      // No eager catalog dump on wake.
      expect(flux.componentNote()).toBe("");
      // Maintainer gives it todo while it is awake.
      expect((core as any).maintainer.giveComponent("todo", flux)).toBe(true);
      const call = flux.newTurn("tidy", "@flux-k8s show the todo", null);
      call.guest = true;
      call.callIn = "caller";
      expect(flux.compose(call, false)).toBe("@flux-k8s show the todo");
      const todo = await flux.botTool("app_component_usage", { name: "todo" }, "coordinator");
      expect(todo).toMatchObject({ name: "todo", yours: true });
    } finally { await core.shutdown(); }
  });

  // Components on demand: app_component_usage gives one whole usage to the coordinator, not to a worker.
  it("app_component_usage gives a component's whole usage to the bot, not to a worker", async () => {
    const dir = tempDir("component-usage");
    const folder = tempDir("component-usage-flux");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    writeLibrary(dir);
    saveProjectRow(dir, { id: FLUX, name: "flux-k8s", folder, avatar: "cloud" });
    const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
      routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      const flux = ((core as any).bots as Map<string, Bot>).get(FLUX)! as any;
      flux.setComponentList(["status"]);
      expect(flux.componentNote()).toBe("");
      const status = await flux.botTool("app_component_usage", { name: "status" }, "coordinator");
      expect(status).toEqual({ name: "status", yours: true, command: null, usage: "- status: Status card: one line saying whether something is OK.\n  Data: {\"ok\": true}\n  Sizes: 2x1, 2x2\n  Icon: 📊" });
      const gitlog = await flux.botTool("app_component_usage", { name: "GitLog" }, "coordinator");
      expect(gitlog).toMatchObject({ name: "gitlog", yours: false, command: "printf '{\"n\":3}'" });
      expect(gitlog.note).toContain('<component name="gitlog">add it to my list</component>');
      await expect(flux.botTool("app_component_usage", { name: "nope" }, "coordinator")).rejects.toThrow(/No component named "nope"\. The library has: .*status/);
      await expect(flux.botTool("app_component_usage", { name: "status" }, "worker")).rejects.toThrow(/Only the bot itself/);
    } finally { await core.shutdown(); }
  });
});
