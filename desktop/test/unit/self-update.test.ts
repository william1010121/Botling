// What the core keeps of the app replacing itself (core/self-update.ts): the `healthy` handshake the install script waits for,
// and the notice of a newer signed release in the main bot's chat. The rest of self-update is botling.dev's.
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, until } from "../helpers";
import { ReleaseNotices, STAGE_BEFORE_QUIT, confirmHealthy, confirmHealthyWhen, installAndQuit, updateFolder, type NoticeBot } from "../../src/core/self-update";

class FakeBot implements NoticeBot {
  notices: { text: string; choices?: { label: string; recommended?: boolean }[]; onPick?: (index: number) => void }[] = [];
  appNotice(text: string, choices?: { label: string; recommended?: boolean }[], onPick?: (index: number) => void) {
    this.notices.push({ text, ...(choices ? { choices } : {}), ...(onPick ? { onPick } : {}) });
    return `n${this.notices.length}`;
  }
}

function desk(root: string, over: Partial<ConstructorParameters<typeof ReleaseNotices>[0]> = {}) {
  const main = new FakeBot();
  const builds = { announceRelease: (release: Parameters<ReleaseNotices["announce"]>[0]) => notices.announce(release) };
  const notices = new ReleaseNotices({ root: join(root, "core"), developerMode: () => true, mainBot: () => main, log: () => {}, ...over });
  return { builds, main, notices };
}

afterEach(() => { vi.useRealTimers(); });

describe("the healthy handshake", () => {
  const install = (root: string, extra: Record<string, string> = {}) => {
    mkdirSync(updateFolder(root), { recursive: true });
    writeFileSync(join(updateFolder(root), "state.json"), JSON.stringify({ from: { path: "/a.app" }, to: { path: "/b.app" }, requesterID: "DEV", note: "" }));
    for (const [name, text] of Object.entries(extra)) writeFileSync(join(updateFolder(root), name), text);
  };

  it("a build that ran long enough writes `healthy`, and leaves the install state for botling.dev", () => {
    vi.useFakeTimers();
    const root = tempDir("self-update");
    install(root);
    expect(confirmHealthy(root, 8_000)).not.toBeNull();
    vi.advanceTimersByTime(7_999);
    expect(existsSync(join(updateFolder(root), "healthy"))).toBe(false);
    vi.advanceTimersByTime(1);
    expect(existsSync(join(updateFolder(root), "healthy"))).toBe(true);
    expect(existsSync(join(updateFolder(root), "state.json"))).toBe(true);
  });

  it("does nothing without an install under way, after a roll-back, or with a state it cannot read", () => {
    const none = tempDir("self-update");
    expect(confirmHealthy(none, 1)).toBeNull();
    const rolled = tempDir("self-update");
    install(rolled, { "rolled-back": "could not copy the new build\n" });
    expect(confirmHealthy(rolled, 1)).toBeNull();
    const broken = tempDir("self-update");
    install(broken);
    writeFileSync(join(updateFolder(broken), "state.json"), "{ not json");
    expect(confirmHealthy(broken, 1)).toBeNull();
  });
});

describe("installing a build (core/server.ts installAndRestart)", () => {
  const deps = (over: Partial<Parameters<typeof installAndQuit>[2]> = {}) => {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        prepareRestart: () => { calls.push("checkpoint"); },
        cancelRestart: () => { calls.push("cancel"); },
        spawn: (command: string[], log: string) => { calls.push(`spawn ${command.join(" ")} > ${log}`); },
        app: { request: async (op: string) => { calls.push(`ask ${op}`); return { ok: true }; } },
        log: (line: string) => { calls.push(`log ${line}`); },
        ...over,
      } as Parameters<typeof installAndQuit>[2],
    };
  };

  it("2.x: checkpoints, starts the script, then asks main to quit", async () => {
    const { calls, deps: given } = deps();
    installAndQuit(["/usr/bin/nohup", "x"], "/l", given);
    await vi.waitFor(() => expect(calls).toEqual(["checkpoint", "spawn /usr/bin/nohup x > /l", "ask quit"]));
  });

  it("Botling 3: the window and botlingd stop through quitForInstall (never a plain quit ask)", async () => {
    const order: string[] = [];
    const { calls, deps: given } = deps({ app: { request: async () => { order.push("ask"); return { ok: true }; }, quitForInstall: async () => { order.push("quitForInstall"); } } });
    installAndQuit(["s"], "/l", given);
    await vi.waitFor(() => expect(order).toEqual(["quitForInstall"]));
    expect(calls).toEqual(["checkpoint", "spawn s > /l"]);
  });

  it("a script that does not start cancels the checkpoint and quits nothing; a failed stop is logged", async () => {
    const quit = vi.fn(async () => {});
    const { calls, deps: given } = deps({ spawn: () => { throw new Error("no bash"); }, app: { request: async () => ({ ok: true }), quitForInstall: quit } });
    expect(() => installAndQuit(["s"], "/l", given)).toThrow("no bash");
    expect(calls).toEqual(["checkpoint", "cancel"]);
    expect(quit).not.toHaveBeenCalled();
    const failing = deps({ app: { request: async () => ({ ok: true }), quitForInstall: async () => { throw new Error("window gone"); } } });
    installAndQuit(["s"], "/l", failing.deps);
    await vi.waitFor(() => expect(failing.calls.slice(-2)).toEqual(["cancel", "log install: could not stop for the install: window gone"]));
  });
});

describe("the staged installer handshake", () => {
  function setup(script: string, program = "/bin/bash") {
    const dir = tempDir("installer-handshake");
    const gate = join(dir, "peer-closed");
    const command = [program, "-c", script, "installer", gate, ...Array.from({ length: 8 }, () => ""), STAGE_BEFORE_QUIT];
    const logPath = join(dir, "install.log");
    const quitForInstall = vi.fn(async () => {});
    const deps = {
      prepareRestart: vi.fn(() => {}), cancelRestart: vi.fn(), log: vi.fn(),
      app: { request: vi.fn(), quitForInstall },
    };
    return { command, logPath, gate, deps, quitForInstall };
  }

  it("refuses a staged install when the app cannot request a graceful restart", () => {
    const { command, logPath, deps } = setup("exit 0");
    const app = { request: vi.fn() };
    expect(() => installAndQuit(command, logPath, { ...deps, app })).toThrow("cannot request an install restart");
    expect(existsSync(logPath)).toBe(false);
    expect(deps.prepareRestart).not.toHaveBeenCalled();
    expect(app.request).not.toHaveBeenCalled();
  });

  it.each([
    ["exit 0", "ended before staging finished"],
    ["printf 'not-ready\\n' >&3", "did not confirm staging"],
  ])("rejects the script response from %s", async (script, reason) => {
    const { command, logPath, deps, quitForInstall } = setup(script);
    await expect(installAndQuit(command, logPath, deps)).rejects.toThrow(reason);
    expect(deps.prepareRestart).not.toHaveBeenCalled();
    expect(quitForInstall).not.toHaveBeenCalled();
  });

  it("rejects spawn errors before making a checkpoint", async () => {
    const { command, logPath, deps, quitForInstall } = setup("exit 0", "/nonexistent/bin/nohup");
    await expect(installAndQuit(command, logPath, deps)).rejects.toMatchObject({ code: "ENOENT" });
    expect(deps.prepareRestart).not.toHaveBeenCalled();
    expect(quitForInstall).not.toHaveBeenCalled();
  });

  it("cancels the checkpoint when the installer closes the pipe before the quit reply", async () => {
    const { command, logPath, gate, deps, quitForInstall } = setup('printf "staged\\n" >&3; exec 3>&-; : > "$1"');
    deps.prepareRestart.mockImplementation(() => {
      execFileSync("/bin/bash", ["-c", 'until [ -f "$1" ]; do sleep 0.02; done', "_", gate], { timeout: 2_000 });
    });
    await expect(installAndQuit(command, logPath, deps)).rejects.toMatchObject({ code: "EPIPE" });
    expect(deps.prepareRestart).toHaveBeenCalledTimes(1);
    expect(deps.cancelRestart).toHaveBeenCalledTimes(1);
    expect(quitForInstall).not.toHaveBeenCalled();
  });

  it("cancels the checkpoint when the window quit request fails after staging", async () => {
    const { command, logPath, deps, quitForInstall } = setup("printf 'staged\\n' >&3; IFS= read -r reply <&3");
    quitForInstall.mockRejectedValueOnce(new Error("no window"));
    await installAndQuit(command, logPath, deps);
    await vi.waitFor(() => expect(deps.log).toHaveBeenCalledWith("install: could not stop for the install: no window"));
    expect(deps.prepareRestart).toHaveBeenCalledTimes(1);
    expect(deps.cancelRestart).toHaveBeenCalledTimes(1);
  });
});

describe("the healthy handshake in Botling 3", () => {
  const install = (root: string) => {
    mkdirSync(updateFolder(root), { recursive: true });
    writeFileSync(join(updateFolder(root), "state.json"), JSON.stringify({ from: { path: "/a.app" }, to: { path: "/b.app" }, requesterID: "DEV", note: "" }));
  };

  it("counts only a window that stayed attached, and reads the install state at start (botling.dev may finish it first)", async () => {
    vi.useFakeTimers();
    const root = tempDir("self-update");
    install(root);
    let attach!: () => void;
    const attached = new Promise<void>((resolve) => { attach = resolve; });
    const asked: number[] = [];
    confirmHealthyWhen(root, (ms) => { asked.push(ms); return attached; }, 8_000);
    expect(asked).toEqual([8_000]);
    // botling.dev finishing the state before the window attached must not stop `healthy`.
    rmSync(join(updateFolder(root), "state.json"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(existsSync(join(updateFolder(root), "healthy"))).toBe(false);
    // The gate resolves once a window stayed attached that long (ShellBridge.windowHeld): `healthy` follows at once.
    attach();
    await vi.advanceTimersByTimeAsync(0);
    expect(existsSync(join(updateFolder(root), "healthy"))).toBe(true);
  });

  it("without a window gate it is the 2.x handshake; without an install under way nothing waits", async () => {
    vi.useFakeTimers();
    const root = tempDir("self-update");
    install(root);
    confirmHealthyWhen(root, undefined, 8_000);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(existsSync(join(updateFolder(root), "healthy"))).toBe(true);
    const none = tempDir("self-update");
    const gate = vi.fn(() => new Promise<void>(() => {}));
    confirmHealthyWhen(none, gate, 1);
    expect(gate).not.toHaveBeenCalled();
  });
});

describe("a newer release", () => {
  const release = { version: "2.0.2", name: "Botling 2.0.2", url: "https://github.com/william1010121/Botling/releases/tag/v2.0.2", current: "2.0.1", unavailable: null };

  it("is an update notice in the main bot's chat; Install and restart installs it, once per version and run", async () => {
    const root = tempDir("self-update");
    const asks: string[] = [];
    let answer: { ok: boolean; error?: string } = { ok: false, error: "No compatible macOS ZIP in this release" };
    const { builds, main } = desk(root, { installRelease: async () => { asks.push("install"); return answer; } });
    builds.announceRelease(release);
    const card = main.notices.at(-1)!;
    expect(card.text).toContain("**Botling 2.0.2** is available (running 2.0.1).");
    expect(card.text).toContain("[Botling 2.0.2](https://github.com/william1010121/Botling/releases/tag/v2.0.2)");
    expect(card.choices!.map((choice) => choice.label)).toEqual(["Install and restart", "Not now"]);
    expect(asks).toEqual([]);
    builds.announceRelease(release);
    expect(main.notices).toHaveLength(1);
    card.onPick!(0);
    await vi.waitFor(() => expect(main.notices.at(-1)!.text).toBe("Couldn't install Botling 2.0.2: No compatible macOS ZIP in this release"));
    expect(asks).toEqual(["install"]);
    // A failed install may be offered again.
    answer = { ok: true };
    builds.announceRelease(release);
    main.notices.at(-1)!.onPick!(0);
    await vi.waitFor(() => expect(asks).toEqual(["install", "install"]));
    expect(main.notices.at(-1)!.choices).toBeDefined();
  });

  it("shows in the main bot's chat only while developer mode is on; otherwise the sidebar entry is the way to update", () => {
    const root = tempDir("self-update");
    let developerMode = false;
    const { builds, main } = desk(root, { developerMode: () => developerMode, installRelease: async () => ({ ok: true }) });
    expect(builds.announceRelease(release)).toBeNull();
    expect(main.notices).toHaveLength(0);
    // Not remembered as announced or declined: turning developer mode on shows it at the next check.
    developerMode = true;
    expect(builds.announceRelease(release)).not.toBeNull();
    expect(main.notices).toHaveLength(1);
    developerMode = false;
    expect(builds.announceRelease({ ...release, version: "2.0.3" })).toBeNull();
    expect(main.notices).toHaveLength(1);
  });

  it("Not now is remembered for that version; one that cannot be installed here says why, with no button", () => {
    const root = tempDir("self-update");
    const { builds, main } = desk(root, { installRelease: async () => ({ ok: true }) });
    builds.announceRelease(release);
    main.notices.at(-1)!.onPick!(1);
    const again = desk(root, { installRelease: async () => ({ ok: true }) });
    expect(again.builds.announceRelease(release)).toBeNull();
    expect(again.main.notices).toHaveLength(0);
    expect(again.builds.announceRelease({ ...release, version: "2.0.3", unavailable: "Update trust is not configured" })).not.toBeNull();
    expect(again.main.notices.at(-1)!.text).toMatch(/It can't be installed from here: Update trust is not configured$/);
    expect(again.main.notices.at(-1)!.choices).toBeUndefined();
  });
});


describe("an install script that cannot be started (core/self-update.ts installAndQuit)", () => {
  it("an error that comes a moment after spawn (no nohup, no bash) cancels the checkpoint and quits nothing", async () => {
    const calls: string[] = [];
    const quit = vi.fn(async () => {});
    installAndQuit(["/nope/nohup"], "/l", {
      prepareRestart: () => { calls.push("checkpoint"); },
      cancelRestart: () => { calls.push("cancel"); },
      spawn: () => Promise.reject(new Error("spawn /nope/nohup ENOENT")),
      app: { request: async () => ({ ok: true }), quitForInstall: quit },
      log: (line) => { calls.push(`log ${line}`); },
    });
    await vi.waitFor(() => expect(calls).toEqual(["checkpoint", "cancel", "log install: the install script did not start, nothing was quit: spawn /nope/nohup ENOENT"]));
    expect(quit).not.toHaveBeenCalled();
  });

  it("the real spawnInstaller rejects for a program that is not there, and resolves for one that runs", async () => {
    const { spawnInstaller } = await import("../../src/core/self-update");
    const dir = tempDir("self-update-spawn");
    await expect(spawnInstaller(["/nonexistent/bin/nohup"], join(dir, "log"))).rejects.toThrow(/ENOENT/);
    await expect(spawnInstaller(["/bin/echo", "hi"], join(dir, "log"))).resolves.toBeUndefined();
  });
});

describe("the install script outlives the process that started it (spawnInstaller)", () => {
  it("with the options spawnInstaller uses, a parent that is killed outright does not take the script along; the script is its own group leader", async () => {
    const { installerSpawnOptions } = await import("../../src/core/self-update");
    const { spawn } = await import("node:child_process");
    const { openSync, readFileSync } = await import("node:fs");
    const dir = tempDir("self-update-outlive");
    const logPath = join(dir, "install.log");
    const out = openSync(logPath, "a");
    const options = installerSpawnOptions(out);
    expect(options).toMatchObject({ detached: true, stdio: ["ignore", out, out] });
    // The parent starts the script with those options, prints its pid, and is then killed with SIGKILL.
    const parent = spawn(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const child = spawn("/bin/sh", ["-c", "echo $$ > ${join(dir, "pid")}; echo pgid $(ps -o pgid= -p $$) >> ${logPath}; sleep 3; echo survived >> ${logPath}"],
        { detached: true, stdio: ["ignore", 1, 1] });
      child.unref();
      setTimeout(() => {}, 60000);
    `], { stdio: ["ignore", out, out] });
    await until(() => existsSync(join(dir, "pid")) || null, { timeout: 5_000, every: 50, what: "the script's pid file" });
    const pid = Number(readFileSync(join(dir, "pid"), "utf8").trim());
    expect(pid).toBeGreaterThan(1);
    const parentGone = new Promise<void>((resolve) => { parent.once("exit", () => resolve()); });
    parent.kill("SIGKILL");
    await parentGone;
    expect(() => process.kill(pid, 0)).not.toThrow();
    await until(() => readFileSync(logPath, "utf8").includes("survived") || null, { timeout: 10_000, every: 100, what: "the script to finish" });
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("survived");
    expect(log).toContain(`pgid ${pid}`);
  });
});
