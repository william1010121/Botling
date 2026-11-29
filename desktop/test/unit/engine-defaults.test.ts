// Engine defaults: the primary engine per bot (bot's own choice > the app's default > the first engine it
// has), the app-wide engine set / models / effort a new bot starts with, and "apply to all bots".
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeHeads, readHeads, headsJSON, resolvePrimary } from "../../src/core/heads";
import { applySetting, settingsView, seedEngineDefaults } from "../../src/core/settings";
import { engineDefaultsFor, botChoicesFromDefaults } from "../../src/core/engine-defaults";
import { SettingsChange, Command } from "../../src/contract";
import { Layout } from "../../src/core/store/workspace";
import { CoreHarness } from "../core-harness";
import { tempDir } from "../helpers";

describe("primary engine resolution", () => {
  it("prefers the bot's own choice over the app default", () => {
    const heads = makeHeads(["claude", "codex", "agy"], "codex");
    expect(resolvePrimary(heads, "agy")).toBe("codex");
  });
  it("uses the app default when the bot has no choice of its own", () => {
    const heads = makeHeads(["claude", "codex"], null);
    expect(heads.answerWith).toBeNull();
    expect(resolvePrimary(heads, "codex")).toBe("codex");
  });
  it("falls back to the bot's first engine when neither applies", () => {
    expect(resolvePrimary(makeHeads(["codex", "agy"], null), null)).toBe("codex");
    expect(resolvePrimary(makeHeads(["claude", "codex"], "both"), null)).toBe("claude");
  });
  it("never picks an engine the bot does not have", () => {
    expect(resolvePrimary(makeHeads(["claude", "codex"], null), "agy")).toBe("claude");
    const stale = { ...makeHeads(["claude"], "claude"), answerWith: "agy" as const };
    expect(resolvePrimary(stale, "codex")).toBe("claude");
  });
  it("keeps 'no choice' through bot.json, and reads old files as before", () => {
    const none = makeHeads(["claude", "codex"], null);
    expect(headsJSON(none)).not.toHaveProperty("answerWith");
    expect(readHeads(headsJSON(none), "claude").answerWith).toBeNull();
    expect(readHeads({ engines: ["claude", "codex"], answerWith: "codex" }, "claude").answerWith).toBe("codex");
    expect(readHeads({ engines: ["claude", "codex"], answerWith: "both" }, "codex").answerWith).toBe("codex");
  });
});

describe("the app's engine defaults (settings.json)", () => {
  const view = (raw: Record<string, unknown>) => settingsView(raw).engineDefaults;
  it("starts as before: Claude only, nothing chosen", () => {
    expect(view({})).toEqual({ engines: ["claude"], primary: null, models: { claude: null, codex: null, agy: null }, efforts: { claude: null, codex: null, agy: null } });
  });
  it("saves the engine set, keeping Claude, Codex, Antigravity order and at least one", () => {
    let raw = applySetting({}, { key: "defaultEngines", value: ["agy", "claude"] });
    expect(view(raw).engines).toEqual(["claude", "agy"]);
    raw = applySetting(raw, { key: "defaultEngines", value: [] as never });
    expect(view(raw).engines).toEqual(["claude", "agy"]);
  });
  it("never lets a disabled engine be the primary", () => {
    let raw = applySetting({}, { key: "defaultEngines", value: ["claude", "codex"] });
    raw = applySetting(raw, { key: "defaultPrimaryEngine", value: "codex" });
    expect(view(raw).primary).toBe("codex");
    // Choosing one that is off is refused (kept as it was).
    expect(view(applySetting(raw, { key: "defaultPrimaryEngine", value: "agy" })).primary).toBe("codex");
    // Turning the primary off drops it.
    expect(view(applySetting(raw, { key: "defaultEngines", value: ["claude", "agy"] })).primary).toBeNull();
    // A hand-edited file cannot sneak one in either.
    expect(view({ defaultEngines: ["claude"], defaultPrimaryEngine: "agy" }).primary).toBeNull();
  });
  it("saves a model and an effort per engine, empty meaning the engine's own default", () => {
    let raw = applySetting({}, { key: "defaultEngineModel", value: { engine: "codex", model: "gpt-x" } });
    raw = applySetting(raw, { key: "defaultEngineModel", value: { engine: "claude", model: "opus" } });
    raw = applySetting(raw, { key: "defaultEffort", value: { engine: "claude", effort: "max" } });
    raw = applySetting(raw, { key: "defaultEffort", value: { engine: "codex", effort: "low" } });
    // A level the engine does not support is refused (kept as it was).
    raw = applySetting(raw, { key: "defaultEffort", value: { engine: "agy", effort: "max" } });
    expect(view(raw)).toMatchObject({ models: { claude: "opus", codex: "gpt-x", agy: null }, efforts: { claude: "max", codex: "low", agy: null } });
    raw = applySetting(raw, { key: "defaultEngineModel", value: { engine: "codex", model: null } });
    raw = applySetting(raw, { key: "defaultEffort", value: { engine: "claude", effort: null } });
    expect(view(raw)).toMatchObject({ models: { claude: "opus", codex: null }, efforts: { claude: null, codex: "low" } });
  });
  it("is validated by the contract", () => {
    expect(SettingsChange.safeParse({ key: "defaultEngines", value: ["claude", "codex"] }).success).toBe(true);
    expect(SettingsChange.safeParse({ key: "defaultEngines", value: [] }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "defaultPrimaryEngine", value: "both" }).success).toBe(false);
    expect(SettingsChange.safeParse({ key: "defaultEffort", value: { engine: "codex", effort: "high" } }).success).toBe(true);
    expect(SettingsChange.safeParse({ key: "defaultEffort", value: "high" }).success).toBe(false);
    expect(Command.safeParse({ type: "engineDefaults.applyAll" }).success).toBe(false);
    expect(Command.safeParse({ type: "engineDefaults.applyAll", confirmed: false }).success).toBe(false);
    expect(Command.safeParse({ type: "engineDefaults.applyAll", confirmed: true }).success).toBe(true);
  });
});

describe("new bots take the app's defaults", () => {
  it("seeds engines, primary, models and effort into the new bot's bot.json", () => {
    let raw: Record<string, unknown> = {};
    raw = applySetting(raw, { key: "defaultEngines", value: ["claude", "codex"] });
    raw = applySetting(raw, { key: "defaultPrimaryEngine", value: "codex" });
    raw = applySetting(raw, { key: "defaultEngineModel", value: { engine: "claude", model: "sonnet" } });
    raw = applySetting(raw, { key: "defaultEngineModel", value: { engine: "codex", model: "gpt-x" } });
    raw = applySetting(raw, { key: "defaultEffort", value: { engine: "claude", effort: "medium" } });
    raw = applySetting(raw, { key: "defaultEffort", value: { engine: "codex", effort: "xhigh" } });
    const saved: Record<string, unknown> = {};
    seedEngineDefaults(raw, (key, value) => { saved[key] = value; });
    const heads = readHeads(saved.heads, saved.engine);
    expect(heads.engines).toEqual(["claude", "codex"]);
    // It follows the app's primary rather than keeping a copy of it.
    expect(heads.answerWith).toBeNull();
    expect(resolvePrimary(heads, engineDefaultsFor(raw).primary)).toBe("codex");
    expect(heads.codexModel).toBe("gpt-x");
    expect(saved).toMatchObject({ engine: "codex", model: "sonnet", efforts: { claude: "medium", codex: "xhigh" } });
    expect(saved.effort).toBeUndefined();
  });
  it("seeds nothing new when the app has no defaults (a new bot is Claude as before)", () => {
    const saved: Record<string, unknown> = {};
    seedEngineDefaults({}, (key, value) => { saved[key] = value; });
    expect(saved.heads).toBeUndefined();
    expect(saved.model).toBeUndefined();
  });
  it("maps the defaults to a bot's choices (what apply-to-all writes), clearing what the app leaves empty", () => {
    const defaults = engineDefaultsFor({ defaultEngines: ["codex", "agy"], defaultPrimaryEngine: "agy", defaultEfforts: { agy: "low", codex: "xhigh" } });
    const choices = botChoicesFromDefaults(defaults);
    expect(choices.engines).toEqual(["codex", "agy"]);
    expect(choices.primary).toBe("agy");
    expect(choices).toMatchObject({ model: null, codexModel: null, agyModel: null, efforts: { claude: null, codex: "xhigh", agy: "low" } });
  });
});

describe("through the core", () => {
  const env = (dir: string) => ({ BOTLING_ROUTINE_TICK_MS: "0", BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_IMPORT_FROM: join(dir, "no-import"), HOME: dir });
  it("repairs a partially saved worker speed when the same settings.set is retried after restart", async () => {
    const dir = tempDir("worker-speed-retry");
    let core = new CoreHarness(dir, env(dir));
    const change = { type: "settings.set", change: { key: "codexWorkers", value: { model: null, effort: null, fast: true } } };
    try {
      await core.call({ type: "boot.commit" });
      const first = await core.call({ type: "projects.add", folder: tempDir("worker-speed-first") });
      const second = await core.call({ type: "projects.add", folder: tempDir("worker-speed-second") });
      const third = await core.call({ type: "projects.add", folder: tempDir("worker-speed-third") });
      await core.call({ type: "settings.set", change: { key: "workerDefault", value: { provider: "codex", model: null, effort: null } } });
      await core.call({ type: "settings.set", change: { key: "codexWorkersFollow", value: false } });
      for (const botId of [first.botId, second.botId, third.botId]) {
        await core.call({ type: "bot.configure", botId, codexWorkerFast: false });
      }
      const file = join(Layout.bot(dir, second.botId), "bot.json");
      renameSync(file, file + ".original");
      mkdirSync(file);
      try { await expect(core.call(change)).rejects.toThrow(); }
      finally { rmdirSync(file); renameSync(file + ".original", file); }
      const fast = async (botId: string) => (await core.call({ type: "bot.settings", botId })).codexWorkers?.fast;
      expect(await fast(first.botId)).toBe(true);
      expect(await fast(second.botId)).toBe(false);
      const journal = Layout.settings(dir);
      renameSync(journal, journal + ".original");
      mkdirSync(journal);
      try { await expect(core.call({ type: "bot.configure", botId: third.botId, codexWorkerFast: true })).rejects.toThrow(/read the current app settings/); }
      finally { rmdirSync(journal); renameSync(journal + ".original", journal); }
      // A was acknowledged, C had not yet been reached. A later local edit wins in both cases.
      for (const botId of [first.botId, third.botId]) {
        await core.call({ type: "bot.configure", botId, codexWorkerFast: false });
      }
      expect((await core.call({ type: "settings.get" })).codexWorkers.fast).toBe(true);
      await core.kill();
      core = new CoreHarness(dir, env(dir));
      await core.call({ type: "boot.commit" });
      await core.call(change);
      expect(await fast(first.botId)).toBe(false);
      expect(await fast(second.botId)).toBe(true);
      expect(await fast(third.botId)).toBe(false);
      await core.call({ type: "bot.configure", botId: second.botId, codexWorkerFast: false });
      await core.call(change);
      expect(await fast(second.botId)).toBe(false);

      // A different effective global setting starts a fresh operation over every bot.
      await core.call({ type: "settings.set", change: { key: "codexWorkers", value: { model: null, effort: null, fast: false } } });
      await core.call(change);
      for (const botId of [first.botId, second.botId, third.botId]) expect(await fast(botId)).toBe(true);
    } finally { await core.kill(); }
  }, 60_000);

  it("keeps a writable bot.json and its pending entry intact when reads fail during retry", async () => {
    const dir = tempDir("worker-speed-read-error");
    const target = join(dir, "unreadable");
    const preload = join(dir, "fail-bot-read.cjs");
    writeFileSync(preload, `
      const fs = require("node:fs");
      const read = fs.readFileSync;
      const target = ${JSON.stringify(target)};
      fs.readFileSync = (file, ...args) => {
        if (fs.existsSync(target) && file === read(target, "utf8")) {
          throw Object.assign(new Error("injected read failure"), { code: "EIO" });
        }
        return read(file, ...args);
      };
    `);
    const core = new CoreHarness(dir, { ...env(dir), NODE_OPTIONS: "--require " + JSON.stringify(preload) });
    const retry = () => core.call({ type: "settings.set", change: { key: "codexWorkers", value: { model: null, effort: null, fast: true } } });
    const pending = () => JSON.parse(readFileSync(Layout.settings(dir), "utf8")).pendingCodexWorkerDefaults;
    try {
      await core.call({ type: "boot.commit" });
      const a = (await core.call({ type: "projects.add", folder: tempDir("read-error-a") })).botId;
      const b = (await core.call({ type: "projects.add", folder: tempDir("read-error-b") })).botId;
      const fileA = join(Layout.bot(dir, a), "bot.json");
      const fileB = join(Layout.bot(dir, b), "bot.json");
      await core.call({ type: "settings.set", change: { key: "workerDefault", value: { provider: "codex", model: null, effort: null } } });
      await core.call({ type: "settings.set", change: { key: "codexWorkersFollow", value: false } });
      await core.call({ type: "bot.configure", botId: b, codexWorkers: { model: "existing", effort: "low", fast: false } });

      renameSync(fileB, fileB + ".original");
      mkdirSync(fileB);
      try { await expect(retry()).rejects.toThrow(); }
      finally { rmdirSync(fileB); renameSync(fileB + ".original", fileB); }
      expect(pending()).toEqual({ fastOnly: true, remaining: [b] });
      await core.call({ type: "bot.configure", botId: a, codexWorkerFast: false });
      const override = { provider: "claude", model: "sonnet", effort: "high" };
      await core.call({ type: "bot.configure", botId: b, workerOverride: override });
      const before = readFileSync(fileB, "utf8");
      expect(JSON.parse(before).workerOverride).toEqual(override);
      const inodeA = statSync(fileA).ino;
      const inodeB = statSync(fileB).ino;

      writeFileSync(target, fileB);
      await expect(retry()).rejects.toThrow(/bot\.json/);
      await expect(core.call({ type: "bot.configure", botId: b, workerOverride: null })).rejects.toThrow(/bot\.json/);
      expect(readFileSync(fileB, "utf8")).toBe(before);
      expect(statSync(fileB).ino).toBe(inodeB);
      expect(pending()).toEqual({ fastOnly: true, remaining: [b] });
      unlinkSync(target);

      await retry();
      expect(pending()).toBeUndefined();
      const saved = JSON.parse(before);
      expect(JSON.parse(readFileSync(fileB, "utf8"))).toEqual({ ...saved, codexWorkers: { ...saved.codexWorkers, fast: true } });
      // Even a request to inherit speed must read it first: an unreadable value cannot compare equal to null.
      writeFileSync(target, fileA);
      await expect(core.call({ type: "bot.configure", botId: a, codexWorkerFast: null })).rejects.toThrow(/bot\.json/);
      unlinkSync(target);
      expect(statSync(fileA).ino).toBe(inodeA);
      expect(JSON.parse(readFileSync(fileA, "utf8")).codexWorkers.fast).toBe(false);
    } finally { await core.kill(); }
  }, 60_000);

  it.each(["retry", "new value"])("recovers a crash between bot.json and the global acknowledgement (%s)", async (action) => {
    const dir = tempDir("worker-speed-crash");
    const target = join(dir, "stop-after-bot-write");
    const preload = join(dir, "crash-before-checkpoint.cjs");
    // Interrupt the real child's atomic rename, immediately before the first global checkpoint after A's write.
    writeFileSync(preload, `
      const fs = require("node:fs");
      const rename = fs.renameSync;
      let written = false;
      fs.renameSync = (from, to) => {
        if (written && to === ${JSON.stringify(Layout.settings(dir))}) process.kill(process.pid, "SIGKILL");
        rename(from, to);
        if (fs.existsSync(${JSON.stringify(target)}) && to === fs.readFileSync(${JSON.stringify(target)}, "utf8")) written = true;
      };
    `);
    let core = new CoreHarness(dir, { ...env(dir), NODE_OPTIONS: "--require " + JSON.stringify(preload) });
    const setFast = (fast: boolean) => core.call({ type: "settings.set", change: { key: "codexWorkers", value: { model: null, effort: null, fast } } });
    const local = (botId: string, fast: boolean) => core.call({ type: "bot.configure", botId, codexWorkerFast: fast });
    const speed = async (botId: string) => (await core.call({ type: "bot.settings", botId })).codexWorkers.fast;
    try {
      await core.call({ type: "boot.commit" });
      const a = (await core.call({ type: "projects.add", folder: tempDir("crash-worker-a") })).botId;
      const b = (await core.call({ type: "projects.add", folder: tempDir("crash-worker-b") })).botId;
      await core.call({ type: "settings.set", change: { key: "workerDefault", value: { provider: "codex", model: null, effort: null } } });
      await core.call({ type: "settings.set", change: { key: "codexWorkersFollow", value: false } });
      await local(a, false);
      await local(b, false);
      writeFileSync(target, join(Layout.bot(dir, a), "bot.json"));
      await expect(setFast(true)).rejects.toThrow(/SIGKILL/);
      await core.kill();
      core = new CoreHarness(dir, env(dir));
      await core.call({ type: "boot.commit" });
      expect([await speed(a), await speed(b)]).toEqual([true, false]);
      if (action === "new value") {
        await local(b, true);
        await setFast(false);
        expect([await speed(a), await speed(b)]).toEqual([false, false]);
        return;
      }
      await local(a, false);
      await core.kill();
      core = new CoreHarness(dir, env(dir));
      await core.call({ type: "boot.commit" });
      await setFast(true);
      expect([await speed(a), await speed(b)]).toEqual([false, true]);
    } finally { await core.kill(); }
  }, 60_000);

  it("a project added after the defaults are set starts with them; apply-to-all resets older bots; the primary is the bot's own, else the app's", async () => {
    const dir = tempDir("engine-defaults");
    const c = new CoreHarness(dir, env(dir));
    try {
      await c.call({ type: "boot.commit" });
      const old = await c.call({ type: "projects.add", folder: tempDir("engine-defaults-old") });
      expect(await c.call({ type: "bot.settings", botId: old.botId })).toMatchObject({ engines: ["claude"], model: null, efforts: { claude: null, codex: null, agy: null } });

      await c.call({ type: "settings.set", change: { key: "defaultEngines", value: ["claude", "codex"] } });
      await c.call({ type: "settings.set", change: { key: "defaultPrimaryEngine", value: "codex" } });
      await c.call({ type: "settings.set", change: { key: "defaultEngineModel", value: { engine: "claude", model: "opus" } } });
      await c.call({ type: "settings.set", change: { key: "defaultEffort", value: { engine: "claude", effort: "high" } } });
      await c.call({ type: "settings.set", change: { key: "defaultEffort", value: { engine: "codex", effort: "low" } } });
      // Changing the defaults alone leaves existing bots as they are.
      expect(await c.call({ type: "bot.settings", botId: old.botId })).toMatchObject({ engines: ["claude"], model: null });

      const fresh = await c.call({ type: "projects.add", folder: tempDir("engine-defaults-new") });
      expect(await c.call({ type: "bot.settings", botId: fresh.botId })).toMatchObject({ engines: ["claude", "codex"], model: "opus", efforts: { claude: "high", codex: "low", agy: null }, primary: null, primaryEffective: "codex" });

      // Apply to all asks for confirmation: without it nothing happens.
      await expect(c.call({ type: "engineDefaults.applyAll" })).rejects.toThrow();
      expect(await c.call({ type: "bot.settings", botId: old.botId })).toMatchObject({ engines: ["claude"] });

      // A bot's own primary beats the app's; "no choice" follows it again.
      expect(await c.call({ type: "bot.configure", botId: fresh.botId, primary: "claude" })).toMatchObject({ primary: "claude", primaryEffective: "claude" });
      expect(await c.call({ type: "bot.configure", botId: fresh.botId, primary: null })).toMatchObject({ primary: null, primaryEffective: "codex" });
      await c.call({ type: "bot.configure", botId: fresh.botId, primary: "claude", model: "haiku" });

      const result = await c.call({ type: "engineDefaults.applyAll", confirmed: true });
      expect(result.failed).toEqual([]);
      expect(result.applied).toBeGreaterThanOrEqual(2);
      for (const botId of [old.botId, fresh.botId]) {
        expect(await c.call({ type: "bot.settings", botId })).toMatchObject({ engines: ["claude", "codex"], model: "opus", efforts: { claude: "high", codex: "low", agy: null }, primary: null, primaryEffective: "codex" });
      }
      expect(existsSync(join(dir, "settings.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).defaultPrimaryEngine).toBe("codex");
    } finally { await c.kill(); }
  }, 60_000);
});
