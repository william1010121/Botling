import { describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeUpdateBlock, claudeUpdater } from "../../src/core/claude-update";
import { Doctor, DoctorModel, type CommandResult, type Run } from "../../src/core/doctor";
import { DoctorView, Command, RENDERER_COMMANDS } from "../../src/contract";
import type { DoctorCheck } from "../../src/contract/doctor";
import { COMMAND_SCOPES } from "../../src/protocol";
import { COMMAND_ROUTES } from "../../src/server/intents";
import { tempDir } from "../helpers";

// A process group that stays alive after it was told to end cannot be made from a script: `held` plays one.
const group = vi.hoisted(() => ({ held: false }));
vi.mock("../../src/core/process/tree", async (original) => {
  const real = await original<typeof import("../../src/core/process/tree")>();
  return { ...real, endTree: async (...args: Parameters<typeof real.endTree>) => (await real.endTree(...args)) && !group.held };
});

// Every executable here is a fake shell script in a temporary folder: no test runs a real `claude update`.
function script(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}
/** A native install: ~/.local/bin/claude links to ~/.local/share/claude/versions/<v>. `update` is the fake's own shell. */
function native(update: (paths: { link: string; versions: string }) => string) {
  const home = tempDir("claude-update-home");
  const versions = join(home, ".local/share/claude/versions"), link = join(home, ".local/bin/claude");
  const ran = join(home, "ran");
  script(join(versions, "1.0.0"), `if [ "$1" = update ]; then echo x >> '${ran}'; ${update({ link, versions })}; else echo '1.0.0 (Claude Code)'; fi`);
  script(join(versions, "1.1.0"), "echo '1.1.0 (Claude Code)'");
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(join(versions, "1.0.0"), link);
  return { home, link, ran, updater: (timeoutMs?: number) => claudeUpdater({ locate: () => link, home, ...(timeoutMs ? { timeoutMs } : {}) }) };
}
const relink = ({ link, versions }: { link: string; versions: string }) => `ln -sfn '${versions}/1.1.0' '${link}'; echo updated`;

describe.skipIf(process.platform === "win32")("updating the Claude Code that Botling runs", () => {
  it("runs `update` on that executable and reads the new version back from the same path", async () => {
    const fake = native(relink);
    expect(await fake.updater()()).toEqual({ state: "done", from: "1.0.0", to: "1.1.0", reason: null, detail: null });
    expect(readFileSync(fake.ran, "utf8")).toBe("x\n");
  });

  it("tells a native or npm install from one it must not update, and never runs the latter", async () => {
    const home = tempDir("claude-update-kinds");
    const at = (path: string) => { const full = join(home, path); script(full, `touch '${home}/ran'; echo 1.0.0`); return full; };
    expect(claudeUpdateBlock(at(".local/share/claude/versions/2.0.0"), home)).toBeNull();
    expect(claudeUpdateBlock(at("lib/node_modules/@anthropic-ai/claude-code/cli.js"), home)).toBeNull();
    const cask = at("homebrew/Caskroom/claude-code/1.0.0/claude");
    const formula = at("homebrew/Cellar/claude-code/1.0.0/libexec/lib/node_modules/@anthropic-ai/claude-code/cli.js");
    const wrapper = at("bin/claude");
    expect(claudeUpdateBlock(cask, home)).toBe("homebrew");
    expect(claudeUpdateBlock(formula, home)).toBe("homebrew");
    expect(claudeUpdateBlock(wrapper, home)).toBe("other");
    expect(claudeUpdateBlock(join(home, "missing"), home)).toBe("other");
    for (const [path, reason] of [[cask, "homebrew"], [wrapper, "other"]] as const) {
      expect(await claudeUpdater({ locate: () => path, home })()).toMatchObject({ state: "failed", reason });
    }
    expect(await claudeUpdater({ locate: () => null, home })()).toMatchObject({ state: "failed", reason: "notFound" });
    expect(existsSync(join(home, "ran"))).toBe(false);
  });

  it("reports a failed exit with one clean line of the output", async () => {
    const fake = native(() => "echo first; sleep 0.3; printf '\\033[31mError: no permission\\033[0m\\n' >&2; exit 3");
    expect(await fake.updater()()).toEqual({ state: "failed", from: "1.0.0", to: null, reason: "exit", detail: "Error: no permission" });
  });

  it("does not call it a success when the executable Botling runs kept its version", async () => {
    const fake = native(() => "echo 'Successfully updated from 1.0.0 to version 1.1.0'");
    expect(await fake.updater()()).toMatchObject({ state: "failed", reason: "unchanged", detail: "Successfully updated from 1.0.0 to version 1.1.0" });
  });

  it.each(["Claude Code is up to date (1.0.0)", "You're running 1.0.0, which is newer than the stable channel."])("is no failure when there was nothing newer to install: %s", async (words) => {
    const fake = native(() => `echo "${words}"`);
    expect(await fake.updater()()).toEqual({ state: "done", from: "1.0.0", to: "1.0.0", reason: null, detail: null });
  });

  it("needs a version it can read, before the update (none is started) and after it", async () => {
    const after = native(({ link }) => `rm '${link}'; echo updated`);
    expect(await after.updater()()).toEqual({ state: "failed", from: "1.0.0", to: null, reason: "noVersion", detail: "updated" });
    const home = tempDir("claude-update-mute"), mute = join(home, ".local/share/claude/versions/1.0.0");
    script(mute, `[ "$1" = update ] && touch '${home}/ran'; exit 0`);
    expect(await claudeUpdater({ locate: () => mute, home })()).toMatchObject({ state: "failed", reason: "noVersion" });
    expect(existsSync(join(home, "ran"))).toBe(false);
  });

  it("ends the whole process group at the time limit", async () => {
    let pidFile = "";
    const fake = native(({ link }) => { pidFile = join(dirname(link), "child"); return `sleep 60 & echo $! > '${pidFile}'; wait`; });
    expect(await fake.updater(1_000)()).toMatchObject({ state: "failed", reason: "timeout" });
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(child, 0)).toThrow();
  }, 20_000);

  it("starts no second update until the timed-out one's process group is gone", async () => {
    const fake = native(() => "exec sleep 60"), update = fake.updater(1_000);
    const runs = () => readFileSync(fake.ran, "utf8");
    group.held = true;
    try {
      expect(await update()).toMatchObject({ state: "failed", reason: "timeout" });
      expect(await update()).toMatchObject({ state: "failed", reason: "timeout" });
      expect(runs()).toBe("x\n");
    } finally { group.held = false; }
    await update();
    expect(runs()).toBe("x\nx\n");
  }, 20_000);
});

const check: DoctorCheck = { tool: "claude", name: "Claude Code", isRequired: true, minimum: "2.1.111", status: "ok", version: "1.0.0", path: "/u/bin/claude", auth: null, latest: "1.1.0", summary: "", fix: null };

describe("the Doctor model's Claude update", () => {
  it("runs once however often it is asked, keeps its state across checks and reads the versions again", async () => {
    let finish!: () => void, version = "1.0.0";
    const update = vi.fn(() => new Promise<Awaited<ReturnType<ReturnType<typeof claudeUpdater>>>>(resolve => { finish = () => { version = "1.1.0"; resolve({ state: "done", from: "1.0.0", to: "1.1.0", reason: null, detail: null }); }; }));
    const seen: DoctorView[] = [];
    const model = new DoctorModel({ check: async () => [{ ...check, version }] }, view => seen.push(view), update);
    expect(model.updateClaude().claudeUpdate).toMatchObject({ state: "running" });
    expect(model.updateClaude().claudeUpdate).toMatchObject({ state: "running" });
    expect((await model.run(true)).claudeUpdate).toMatchObject({ state: "running" });
    expect(update).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(model.view().claudeUpdate?.state).toBe("done"));
    expect(model.view().checks[0]!.version).toBe("1.1.0");
    expect(DoctorView.parse(seen.at(-1))).toEqual(model.view());
    model.updateClaude();
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("turns a thrown update into a failure and lets it be asked again", async () => {
    const update = vi.fn(async (): Promise<never> => { throw new Error("boom"); });
    const model = new DoctorModel({ check: async () => [check] }, () => {}, update);
    model.updateClaude();
    await vi.waitFor(() => expect(model.view().claudeUpdate).toMatchObject({ state: "failed", reason: "exit", detail: "boom" }));
    model.updateClaude();
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("marks a Claude check whose install cannot be updated from here", async () => {
    const home = tempDir("claude-update-doctor"), wrapper = join(home, "bin/claude");
    script(wrapper, "echo 1.0.0");
    const run: Run = async (): Promise<CommandResult> => ({ output: "2.1.200", exitCode: 0, timedOut: false });
    const rows = await new Doctor({ locate: tool => tool === "claude" ? wrapper : null, run }).check(false);
    expect(rows[0]).toMatchObject({ tool: "claude", updateBlocked: "other" });
  });

  it("is a command of this machine's own window only", () => {
    expect(Command.safeParse({ type: "doctor.updateClaude" }).success).toBe(true);
    expect(Command.safeParse({ type: "doctor.updateClaude", path: "/tmp/x" }).success).toBe(false);
    expect(RENDERER_COMMANDS.has("doctor.updateClaude")).toBe(true);
    expect(COMMAND_SCOPES["doctor.updateClaude"]).toBe("machine");
    expect(COMMAND_ROUTES["doctor.updateClaude"]).toMatchObject({ kind: "legacy" });
  });
});
