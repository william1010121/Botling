// @vitest-environment jsdom
// The user's per-machine instructions: the store, who may change them, what every bot and worker on a machine is told,
// and the Settings page that edits them.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Command, CommandTypeEnum, MACHINE_PROMPT_MAX, RENDERER_COMMANDS, USER_ONLY_COMMAND_TYPES } from "../../src/contract";
import { claudeWorkerLaunch } from "../../src/core/agent/claude-worker-launch";
import { forgetSatellitePrompt, machinePromptFor, machinePromptStamp, readMachinePrompts, setMachinePrompt } from "../../src/core/machine-prompts";
import { composeClaudeWorker } from "../../src/core/prompt-arch";
import { machineInstructions } from "../../src/core/prompt-arch/machine-words";
import { Core } from "../../src/core/server";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { READ_COMMANDS } from "../../src/main-v3/adapter-types";
import { COMMAND_SCOPES } from "../../src/protocol/scopes";
import { MachinePromptSettings } from "../../src/renderer/MachinePromptSettings";
import { COMMAND_ROUTES } from "../../src/server/intents/commands";
import { grantAllows } from "../../src/server/slots/grant-check";
import { tempDir } from "../helpers";
import { fakeClient, fakeCommand, foreign, setReactActEnvironment } from "../helpers/typed-fakes";

const MARK = "Search with rg, never grep -r. MARK-7Q";
const TYPES = ["machinePrompts.get", "machinePrompts.set"] as const;

describe("the store", () => {
  it("is empty by default, keeps one text per machine over a reread, and trims", () => {
    const dir = tempDir("machine-prompt");
    expect(readMachinePrompts(dir)).toEqual({ local: "", satellites: {} });
    expect(existsSync(join(dir, "machine-prompts.json"))).toBe(false);
    setMachinePrompt(dir, undefined, "  mac words\n");
    setMachinePrompt(dir, "satA", "a words");
    expect(readMachinePrompts(dir)).toEqual({ local: "mac words", satellites: { satA: "a words" } });
    expect(machinePromptFor(dir)).toBe("mac words");
    expect(machinePromptFor(dir, "satA")).toBe("a words");
    expect(machinePromptFor(dir, "satB")).toBe("");
    expect(machinePromptFor(dir, "constructor")).toBe("");
  });

  it("refuses a text over the limit whole and changes nothing; the limit itself is taken", () => {
    const dir = tempDir("machine-prompt-cap");
    setMachinePrompt(dir, undefined, "kept");
    expect(() => setMachinePrompt(dir, undefined, "x".repeat(MACHINE_PROMPT_MAX + 1))).toThrow(/4001 characters; the limit is 4000. Nothing was saved/);
    expect(machinePromptFor(dir)).toBe("kept");
    setMachinePrompt(dir, undefined, "字".repeat(MACHINE_PROMPT_MAX));
    expect(machinePromptFor(dir)).toHaveLength(MACHINE_PROMPT_MAX);
  });

  it("a blank text removes it, and a removed satellite's text is forgotten", () => {
    const dir = tempDir("machine-prompt-forget");
    setMachinePrompt(dir, undefined, "mac");
    setMachinePrompt(dir, "satA", "a");
    setMachinePrompt(dir, undefined, " \n ");
    expect(machinePromptFor(dir)).toBe("");
    forgetSatellitePrompt(dir, "satA");
    expect(readMachinePrompts(dir)).toEqual({ local: "", satellites: {} });
  });

  it("keeps what another build wrote, skips what it cannot use, and reads a damaged file as empty without losing it", () => {
    const dir = tempDir("machine-prompt-compat"), file = join(dir, "machine-prompts.json");
    writeFileSync(file, JSON.stringify({ local: "mac", satellites: { satA: 3, satB: "b" }, later: { a: 1 } }));
    expect(readMachinePrompts(dir)).toEqual({ local: "mac", satellites: { satB: "b" } });
    setMachinePrompt(dir, undefined, "new");
    writeFileSync(join(dir, "machine-prompts.json"), JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), satellites: { satB: "b", satC: "x".repeat(MACHINE_PROMPT_MAX + 1) } }));
    expect(machinePromptFor(dir, "satC")).toBe("");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ local: "new", later: { a: 1 }, satellites: { satB: "b" } });
    writeFileSync(file, "{ not json");
    expect(readMachinePrompts(dir)).toEqual({ local: "", satellites: {} });
    expect(readdirSync(dir).some((name) => name.startsWith("machine-prompts.json.corrupt-"))).toBe(true);
  });

  it("stamps a head only when this machine has a text, and differently for another text", () => {
    const dir = tempDir("machine-prompt-stamp");
    setMachinePrompt(dir, "satA", "only there");
    expect(machinePromptStamp(dir)).toEqual([]);
    setMachinePrompt(dir, undefined, "one");
    const one = machinePromptStamp(dir);
    setMachinePrompt(dir, undefined, "two");
    expect(machinePromptStamp(dir)).not.toEqual(one);
  });
});

describe("only the user's window may read or write them", () => {
  it("admin, user-only, never a plugin's", () => {
    for (const type of TYPES) {
      expect(USER_ONLY_COMMAND_TYPES).toContain(type);
      expect(RENDERER_COMMANDS.has(type)).toBe(true);
      expect(COMMAND_SCOPES[type]).toBe("admin");
      expect(COMMAND_ROUTES[type]).toBeTruthy();
      expect(CommandTypeEnum.options).not.toContain(type);
      const row = foreign<Parameters<typeof grantAllows>[0]>({ name: "my.plugin", builtin: true, enabled: true, codeHash: "a".repeat(64), author: "user",
        manifest: { tier: "write", reads: [], requests: [type], owns: [], provides: [], requires: [], uses: [], clients: [], needsShell: [] },
        grants: { ["a".repeat(64)]: { tier: "write", reads: [], requests: [type], grantedBy: "user", at: 1 } } });
      expect(grantAllows(row, { plugin: "my.plugin", codeHash: "a".repeat(64) }, fakeCommand({ type, text: "x" }), "this Mac"))
        .toEqual({ ok: false, detail: "Machine prompts are read and changed only by the user in this machine's window." });
    }
    expect(READ_COMMANDS.has("machinePrompts.get")).toBe(true);
    expect(READ_COMMANDS.has("machinePrompts.set")).toBe(false);
    expect(COMMAND_ROUTES["machinePrompts.set"]).toMatchObject({ kind: "legacy", replay: "reserveSlot" });
    expect(Command.safeParse({ type: "machinePrompts.set", satelliteId: "../x", text: "a" }).success).toBe(false);
  });
});

describe("what runs on this machine is told", () => {
  const start = (dataDir: string) => {
    const core: any = new Core({ dataDir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    core.activated = true;
    return core;
  };

  it("every bot and worker prompt of the three engines gets it, byte for byte as before when empty, and it survives a restart", async () => {
    const dir = tempDir("machine-prompt-core");
    let core = start(dir);
    const run = (cmd: Command) => core.handle(cmd, new AbortController().signal);
    const texts = () => {
      const bot = core.bots.get(MAIN_BOT_ID), profile = bot.profile;
      const options = bot.workers.claudeOptions();
      const launch = claudeWorkerLaunch(options, foreign<Parameters<typeof claudeWorkerLaunch>[1]>({ id: "w1", type: null, engineData: {}, startedBy: undefined }),
        { command: "claude", cwd: dir, sessionId: "", resume: false, allowedTools: [] }, "session");
      return {
        claudeHead: core.prompts(profile, "claude").system, codexHead: core.prompts(profile, "codex").system, agyHead: core.prompts(profile, "agy").system,
        claudeWorker: launch.systemPrompt!, codexWorker: core.codexWorkerPrompt(profile), agyWorker: core.agyWorkerPrompt(profile),
        fallbackWorker: core.prompts(profile, "codex").codexWorkerSystem,
      };
    };
    try {
      const before = texts();
      const bot = core.bots.get(MAIN_BOT_ID);
      const reload = vi.spyOn(bot, "reloadPlugins");
      const stamp = bot.options.pluginStamp();
      // A satellite's text never reaches this machine.
      await run({ type: "machinePrompts.set", satelliteId: "satA", text: "THERE-ONLY" });
      expect(texts()).toEqual(before);
      expect(reload).not.toHaveBeenCalled();
      expect(bot.options.machinePrompt("satA")).toBe("THERE-ONLY");

      await run({ type: "machinePrompts.set", text: MARK });
      expect(reload).toHaveBeenCalled();
      expect(bot.options.pluginStamp()).not.toEqual(stamp);
      for (const [name, text] of Object.entries(texts())) {
        expect(text, name).toContain(machineInstructions(MARK));
        expect(text.replace(`\n${machineInstructions(MARK)}`, ""), name).toBe(before[name as keyof typeof before]);
        expect(text, name).not.toContain("THERE-ONLY");
      }
      await expect(run({ type: "machinePrompts.set", text: "x".repeat(MACHINE_PROMPT_MAX + 1) })).rejects.toThrow(/the limit is 4000/);

      await core.shutdown?.();
      core = start(dir);
      expect(await run({ type: "machinePrompts.get" })).toEqual({ local: MARK, satellites: { satA: "THERE-ONLY" } });
      expect(texts().claudeHead).toContain(MARK);
      await run({ type: "machinePrompts.set", text: "" });
      expect(texts()).toEqual(before);
    } finally { await core.shutdown?.(); }
  });

  it("an empty text adds nothing to a Claude worker's text", () => {
    expect(composeClaudeWorker({ machine: "" }).text).toBe(composeClaudeWorker({}).text);
    expect(composeClaudeWorker({ machine: MARK }).text).toContain(machineInstructions(MARK));
  });
});

describe("Settings → Machine prompt", () => {
  type Answers = (command: Record<string, any>) => Promise<unknown>;
  async function mount(answer: Answers, satellitesOn = true) {
    setReactActEnvironment(true);
    const element = document.createElement("div");
    document.body.append(element);
    const root = createRoot(element);
    const sent: Record<string, any>[] = [];
    const client = fakeClient((command) => { sent.push(command); return answer(command); });
    await act(async () => { root.render(createElement(MachinePromptSettings, { client, lang: "en", satellitesOn })); });
    const area = () => element.querySelector("textarea")!;
    const button = (label: string) => element.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), value);
      area().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const press = (label: string) => act(async () => { button(label)!.click(); });
    const choose = (value: string) => act(async () => {
      const select = element.querySelector("select")!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const close = () => act(async () => { root.unmount(); element.remove(); });
    return { element, sent, area, button, type, press, choose, close };
  }
  const answers = (over: Partial<Record<string, Answers>> = {}): Answers => async (command) => {
    if (over[command.type]) return over[command.type]!(command);
    if (command.type === "machinePrompts.get") return { local: "saved mac", satellites: { satA: "saved box" } };
    if (command.type === "satellites.list") return { satellites: [{ id: "satA", name: "box" }] };
    return { local: command.satelliteId ? "saved mac" : command.text, satellites: { satA: command.satelliteId ? command.text : "saved box" } };
  };

  it("edits and saves the chosen machine's text", async () => {
    window.localStorage.clear();
    const page = await mount(answers());
    expect(page.area().value).toBe("saved mac");
    expect(page.button("Save")!.disabled).toBe(true);
    await page.choose("satA");
    expect(page.area().value).toBe("saved box");
    await page.type("use rg");
    await page.press("Save");
    expect(page.sent.at(-1)).toEqual({ type: "machinePrompts.set", satelliteId: "satA", text: "use rg" });
    expect(page.element.textContent).not.toContain("Unsaved");
    await page.close();
  });

  it("keeps an unsaved text over closing the page, shows a refused save's reason, and can discard", async () => {
    window.localStorage.clear();
    const refused = answers({ "machinePrompts.set": async () => { throw new Error("disk is full"); } });
    const first = await mount(refused, false);
    expect(first.element.querySelector("select")).toBeNull();
    await first.type("half written");
    await first.press("Save");
    expect(first.element.querySelector("[role=alert]")!.textContent).toBe("Not saved: disk is full");
    expect(first.area().value).toBe("half written");
    await first.close();
    const again = await mount(refused, false);
    expect(again.area().value).toBe("half written");
    expect(again.element.textContent).toContain("Unsaved");
    await again.press("Discard the unsaved changes");
    expect(again.area().value).toBe("saved mac");
    await again.close();
  });

  it("an over-long paste stays whole, says why and cannot be saved; a failed load cannot overwrite", async () => {
    window.localStorage.clear();
    const page = await mount(answers(), false);
    await page.type("y".repeat(MACHINE_PROMPT_MAX + 5));
    expect(page.area().value).toHaveLength(MACHINE_PROMPT_MAX + 5);
    expect(page.button("Save")!.disabled).toBe(true);
    expect(page.element.querySelector("[role=alert]")!.textContent).toContain("Too long");
    await page.close();
    window.localStorage.clear();
    const broken = await mount(answers({ "machinePrompts.get": async () => { throw new Error("no core"); } }), false);
    expect(broken.area().disabled).toBe(true);
    expect(broken.element.querySelector("[role=alert]")!.textContent).toBe("no core");
    await broken.close();
  });

  it("Escape that ends an input method's composition does not reach the window (which closes Settings)", async () => {
    window.localStorage.clear();
    const page = await mount(answers(), false);
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    await act(async () => { page.area().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true })); });
    expect(heard).not.toHaveBeenCalled();
    await act(async () => { page.area().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener("keydown", heard);
    await page.close();
  });
});
