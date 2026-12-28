import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { inspectInstall, latestVersion, providerUpdater, type Tool, type UpdaterOptions } from "../../src/core/provider-update";
import { Doctor, DoctorModel, runCommand, type CommandResult, type Run } from "../../src/core/doctor";
import { atWork } from "../../src/core/server/dev-install";
import { coreProcessOptions } from "../../src/core/core-process";
import { Core } from "../../src/core/server";
import { DoctorView, Command, RENDERER_COMMANDS } from "../../src/contract";
import type { DoctorCheck, ProviderUpdate } from "../../src/contract/doctor";
import { COMMAND_SCOPES } from "../../src/protocol";
import { COMMAND_ROUTES } from "../../src/server/intents";
import { fakeCli, tempDir } from "../helpers";

// A process group that stays alive after it was told to end cannot be made from a script: `held` plays one.
const group = vi.hoisted(() => ({ held: false }));
vi.mock("../../src/core/process/tree", async (original) => {
  const real = await original<typeof import("../../src/core/process/tree")>();
  return { ...real, endTree: async (...args: Parameters<typeof real.endTree>) => (await real.endTree(...args)) && !group.held };
});

// The real app's runtime check needs macOS and a signed agy: `refuses` plays a machine where agy is there and then is not accepted.
const agyRuntime = vi.hoisted(() => ({ refuses: null as string | null }));
vi.mock("../../src/core/agy-runtime-settings", async (original) => {
  const real = await original<typeof import("../../src/core/agy-runtime-settings")>();
  return {
    ...real,
    agyRuntimeStatus: (...args: Parameters<typeof real.agyRuntimeStatus>) => agyRuntime.refuses
      ? { saved: agyRuntime.refuses, override: null, effective: agyRuntime.refuses, valid: true, message: "Verified." } : real.agyRuntimeStatus(...args),
    validateAgyRuntimePath: (...args: Parameters<typeof real.validateAgyRuntimePath>) => {
      if (agyRuntime.refuses) throw new Error("not signed by Google LLC");
      return real.validateAgyRuntimePath(...args);
    },
  };
});

// Every executable here is a fake shell script in a temporary folder: no test runs a real update.
function script(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}
const newHome = (name: string) => realpathSync.native(tempDir(`provider-update-${name}`));
function link(target: string, at: string) {
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at);
}
const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
/** What Node 24 prints for a Codex whose platform package is missing: it ends with Node's own version, and exits 1. */
const BROKEN_SAYS = "Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest";
const BROKEN = `cat >&2 <<'END'
file:///x/node_modules/@openai/codex/bin/codex.js:107
    throw new Error(
          ^

${BROKEN_SAYS}
    at file:///x/node_modules/@openai/codex/bin/codex.js:107:11
    at ModuleJob.run (node:internal/modules/esm/module_job:430:25)

Node.js v24.22.3
END
exit 1`;
const done = (from: string, to: string): ProviderUpdate => ({ state: "done", from, to, reason: null, detail: null });
const update = (tool: Tool, options: UpdaterOptions, confirmed?: boolean) => providerUpdater(options)(tool, confirmed);

/** A native Claude install: ~/.local/bin/claude links to ~/.local/share/claude/versions/<v>. `body` is the fake's `update`. */
function native(body: (paths: { link: string; versions: string }) => string) {
  const home = newHome("claude");
  const versions = join(home, ".local/share/claude/versions"), bin = join(home, ".local/bin/claude"), ran = join(home, "ran");
  script(join(versions, "1.0.0"), `if [ "$1" = update ]; then echo x >> '${ran}'; ${body({ link: bin, versions })}; else echo '1.0.0 (Claude Code)'; fi`);
  script(join(versions, "1.1.0"), "echo '1.1.0 (Claude Code)'");
  link(join(versions, "1.0.0"), bin);
  const options: UpdaterOptions = { locate: () => bin, home };
  return { home, link: bin, ran, options, updater: (timeoutMs?: number) => providerUpdater({ ...options, ...(timeoutMs ? { timeoutMs } : {}) }) };
}
const relink = ({ link: at, versions }: { link: string; versions: string }) => `ln -sfn '${versions}/1.1.0' '${at}'; echo updated`;

/**
 * A Codex installed with npm the way this Mac has it: ~/.local/bin/codex links to the binary inside the global package of
 * ~/.npm-global. `npm` is a fake beside it that records its arguments and does `body` ($pkg: the package folder).
 */
function npmCodex(body = 'write 0.180.0', home = newHome("codex")) {
  const prefix = join(home, ".npm-global"), pkg = join(prefix, "lib/node_modules/@openai/codex");
  const vendor = join(pkg, "node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex");
  const bin = join(home, ".local/bin/codex"), ran = join(home, "npm-ran");
  script(vendor, "echo 'codex-cli 0.177.3'");
  link(vendor, bin);
  script(join(prefix, "bin/npm"), `echo "$@" >> '${ran}'; write() { printf '#!/bin/sh\\necho codex-cli %s\\n' "$1" > '${vendor}'; }; ${body}`);
  return { home, prefix, bin, ran, options: { locate: () => bin, home } satisfies UpdaterOptions };
}

describe.skipIf(process.platform === "win32")("how an engine program was installed, and what updates that install", () => {
  it("follows the links to the npm prefix that holds the package, also from a binary inside it", () => {
    const fake = npmCodex();
    expect(inspectInstall("codex", fake.bin, { home: fake.home })).toMatchObject({
      block: null, lockKey: `npm:${fake.prefix}`, replaces: true, latest: { from: "npm", name: "@openai/codex" },
      run: { file: join(fake.prefix, "bin/npm"), args: ["install", "-g", "--prefix", fake.prefix, "@openai/codex@latest"] },
      copy: `npm i -g --prefix '${fake.prefix}' @openai/codex@latest`,
    });
  });

  it("uses the npm on the search path for a prefix without one, and says so when there is none", () => {
    const home = newHome("codex-npm"), entry = join(home, "prefix/lib/node_modules/@openai/codex/bin/codex.js");
    script(entry, "echo 1.0.0");
    expect(inspectInstall("codex", entry, { home, npm: () => "/x/npm" }).run).toMatchObject({ file: "/x/npm" });
    expect(inspectInstall("codex", entry, { home, npm: () => null })).toMatchObject({ block: "noNpm", run: null });
  });

  it("updates Codex's own installer's copy with `codex update` in the home that owns it", () => {
    const home = newHome("codex-native"), release = join(home, "other-home/packages/standalone/releases/1.0.0/bin/codex"), bin = join(home, ".local/bin/codex");
    script(release, "echo 1.0.0");
    link(release, bin);
    expect(inspectInstall("codex", bin, { home })).toMatchObject({ block: null, replaces: false, lockKey: "native:codex", latest: { from: "codexChannel" },
      run: { file: bin, args: ["update"], env: { CODEX_HOME: join(home, "other-home") } } });
  });

  it("upgrades a Homebrew keg with that Homebrew's brew, and refuses without one", () => {
    const home = newHome("brew"), cask = join(home, "brew/Caskroom/codex/1.0.0/codex"), formula = join(home, "brew/Cellar/claude-code/1.0.0/libexec/lib/node_modules/@anthropic-ai/claude-code/cli.js");
    script(cask, "echo 1.0.0");
    script(formula, "echo 1.0.0");
    expect(inspectInstall("codex", cask, { home })).toMatchObject({ block: "homebrew", run: null, copy: "brew upgrade --cask codex" });
    script(join(home, "brew/bin/brew"), "exit 0");
    const brew = join(home, "brew/bin/brew");
    expect(inspectInstall("codex", cask, { home })).toMatchObject({ block: null, replaces: true, run: { file: brew, args: ["upgrade", "--cask", "codex"] }, latest: { from: "brew", brew, name: "codex", cask: true } });
    expect(inspectInstall("claude", formula, { home })).toMatchObject({ block: null, run: { file: brew, args: ["upgrade", "claude-code"] } });
  });

  it.each([["mise", "bin/mise"], ["volta", "bin/volta-shim"]])("upgrades nothing for an engine that is a shim of Homebrew's %s", (formula, program) => {
    for (const tool of ["claude", "codex"] as const) {
      const home = newHome(`shim-${formula}`), held = join(home, "brew/Cellar", formula, "2026.12.5", program), shim = join(home, "shims", tool);
      script(held, "echo 1.0.0");
      script(join(home, "brew/bin/brew"), "exit 0");
      link(held, shim);
      // No command, and the newest version is the engine's own package's, never the keg's.
      expect(inspectInstall(tool, shim, { home })).toMatchObject({ block: "other", run: null, copy: null, again: null, latest: { from: "npm" } });
    }
  });

  it("takes an @ variant of the engine's own cask as the engine", () => {
    const home = newHome("brew-variant"), cask = join(home, "brew/Caskroom/claude-code@latest/2.0.0/claude"), brew = join(home, "brew/bin/brew");
    script(cask, "echo 2.0.0");
    script(brew, "exit 0");
    expect(inspectInstall("claude", cask, { home })).toMatchObject({ block: null, run: { file: brew, args: ["upgrade", "--cask", "claude-code@latest"] }, latest: { from: "brew", name: "claude-code@latest", cask: true } });
  });

  it("keeps a global package of a prefix under PNPM_HOME as npm's", () => {
    const home = newHome("pnpm-npm"), entry = join(home, "Library/pnpm/lib/node_modules/@openai/codex/bin/codex.js");
    script(entry, "echo 1.0.0");
    expect(inspectInstall("codex", entry, { home, npm: () => "/x/npm" })).toMatchObject({ block: null, lockKey: `npm:${join(home, "Library/pnpm")}` });
  });

  it("leaves a global package of Homebrew's Node to npm", () => {
    const home = newHome("brew-node"), entry = join(home, "brew/Cellar/node@24/24.0.0/lib/node_modules/@openai/codex/bin/codex.js");
    script(entry, "echo 1.0.0");
    expect(inspectInstall("codex", entry, { home, npm: () => "/x/npm" }).run?.args).toEqual(["install", "-g", "--prefix", join(home, "brew/Cellar/node@24/24.0.0"), "@openai/codex@latest"]);
  });

  it.each([
    [".bun/install/global/node_modules/@openai/codex/bin/codex.js", "bun", "bun i -g @openai/codex@latest"],
    ["Library/pnpm/global/5/node_modules/@openai/codex/bin/codex.js", "pnpm", "pnpm add -g @openai/codex@latest"],
    ["project/node_modules/@openai/codex/bin/codex.js", "other", null],
    ["project/node_modules/tool/lib/node_modules/@openai/codex/bin/codex.js", "other", null],
    [".local/share/mise/installs/npm-openai-codex/0.1.0/lib/node_modules/@openai/codex/bin/codex.js", "other", null],
    ["bin/codex", "other", null],
  ])("runs nothing for %s, and offers a command only when it updates that install", (path, block, copy) => {
    const home = newHome("codex-other"), full = join(home, path);
    script(full, "echo 1.0.0");
    expect(inspectInstall("codex", full, { home })).toMatchObject({ block, run: null, copy });
  });

  it("takes the global packages of a mise Node as that Node's npm prefix", () => {
    const home = newHome("mise-node"), prefix = join(home, ".local/share/mise/installs/node/24.0.0"), entry = join(prefix, "lib/node_modules/@openai/codex/bin/codex.js");
    script(entry, "echo 1.0.0");
    expect(inspectInstall("codex", entry, { home, npm: () => "/x/npm" })).toMatchObject({ block: null, lockKey: `npm:${prefix}` });
  });

  it.each([
    [".bun/install/global/node_modules/@anthropic-ai/claude-code/cli.js", "bun", "bun i -g @anthropic-ai/claude-code@latest"],
    ["Library/pnpm/global/5/node_modules/@anthropic-ai/claude-code/cli.js", "pnpm", "pnpm add -g @anthropic-ai/claude-code@latest"],
    ["project/node_modules/@anthropic-ai/claude-code/cli.js", "other", null],
  ])("does not run `claude update` for %s", (path, block, copy) => {
    const home = newHome("claude-other"), full = join(home, path);
    script(full, "echo 1.0.0");
    expect(inspectInstall("claude", full, { home })).toMatchObject({ block, run: null, copy });
  });

  it("keeps Claude's own update for its native installer, its local install and npm, and no other", () => {
    const home = newHome("claude-kinds");
    const at = (path: string) => { const full = join(home, path); script(full, "echo 1.0.0"); return full; };
    const own = at(".local/share/claude/versions/2.0.0"), npm = at("prefix/lib/node_modules/@anthropic-ai/claude-code/cli.js"), wrapper = at("bin/claude");
    const local = at(".claude/local/node_modules/@anthropic-ai/claude-code/cli.js");
    // What installs it again with the program gone: npm for both npm installs, nothing for the native installer.
    expect(inspectInstall("claude", local, { home })).toMatchObject({ block: null, replaces: true, run: { file: local, args: ["update"] },
      again: `npm i --prefix '${join(home, ".claude/local")}' @anthropic-ai/claude-code@latest` });
    expect(inspectInstall("claude", npm, { home }).again).toBe(`npm i -g --prefix '${join(home, "prefix")}' @anthropic-ai/claude-code@latest`);
    expect(inspectInstall("claude", own, { home }).again).toBeNull();
    expect(inspectInstall("claude", own, { home })).toMatchObject({ block: null, replaces: false, run: { file: own, args: ["update"] } });
    expect(inspectInstall("claude", npm, { home })).toMatchObject({ block: null, replaces: true, lockKey: `npm:${join(home, "prefix")}`, run: { file: npm, args: ["update"] } });
    expect(inspectInstall("claude", wrapper, { home })).toMatchObject({ block: "other", run: null, copy: null });
    expect(inspectInstall("claude", join(home, "missing"), { home })).toMatchObject({ block: "other", run: null });
  });

  it("updates only the standalone agy of Antigravity's installer; the tested 1.4.3 runtime is pinned", () => {
    const home = newHome("agy"), own = join(home, ".local/bin/agy"), elsewhere = join(home, "tools/agy"), pinned = join(home, "runtimes/antigravity/1.4.3/agy_acp_server.par");
    for (const path of [own, elsewhere, pinned]) script(path, "echo 1.6.0");
    expect(inspectInstall("antigravity", own, { home })).toMatchObject({ block: null, replaces: true, latest: { from: "agyManifest" },
      run: { file: own, args: ["update"], env: { AGY_CLI_DISABLE_AUTO_UPDATE: undefined } } });
    expect(inspectInstall("antigravity", elsewhere, { home })).toMatchObject({ block: "other", run: null, copy: null });
    expect(inspectInstall("antigravity", pinned, { home })).toMatchObject({ block: "pinned", run: null, copy: null, latest: null });
  });

  it("reads the newest version from where that install gets it", async () => {
    const run: Run = async (path, args) => ({ exitCode: 0, timedOut: false, output: path.endsWith("brew") ? (args[2] === "codex" ? '{"casks":[{"version":"0.180.0,1"}]}' : '{"formulae":[{"versions":{"stable":"2.0.1"}}]}') : "0.181.0\n" });
    const fetchText = async (url: string) => url.includes("codex") ? '{"tag_name":"rust-v0.182.0"}' : '{"version":"1.6.4"}';
    expect(await latestVersion({ from: "npm", name: "@openai/codex" }, { run, npm: () => "/x/npm" })).toBe("0.181.0");
    expect(await latestVersion({ from: "brew", brew: "/b/brew", name: "codex", cask: true }, { run })).toBe("0.180.0");
    expect(await latestVersion({ from: "brew", brew: "/b/brew", name: "claude-code", cask: false }, { run })).toBe("2.0.1");
    expect(await latestVersion({ from: "codexChannel" }, { fetchText })).toBe("0.182.0");
    expect(await latestVersion({ from: "agyManifest" }, { fetchText })).toBe("1.6.4");
    expect(await latestVersion({ from: "agyManifest" }, { fetchText: async () => "<html>" })).toBeNull();
    expect(await latestVersion({ from: "codexChannel" }, { fetchText: async () => { throw new Error("offline"); } })).toBeNull();
  });

  it("takes only a version number as a version", async () => {
    expect(await latestVersion({ from: "codexChannel" }, { fetchText: async () => '{"tag_name":"rust-vnext"}' })).toBeNull();
    expect(await latestVersion({ from: "agyManifest" }, { fetchText: async () => '{"version":"latest"}' })).toBeNull();
  });

  it("reads no version from an HTTP error", async () => {
    const answer = (status: number) => vi.stubGlobal("fetch", async () => new Response('{"version":"1.6.4"}', { status }));
    try {
      answer(500);
      expect(await latestVersion({ from: "agyManifest" })).toBeNull();
      answer(200);
      expect(await latestVersion({ from: "agyManifest" })).toBe("1.6.4");
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([{ exitCode: 1, timedOut: false }, { exitCode: 0, timedOut: true }])("reads no version from a failed npm or brew: %o", async (ending) => {
    const run: Run = async (path) => ({ ...ending, output: path.endsWith("brew") ? '{"formulae":[{"versions":{"stable":"2.0.1"}}]}' : "0.181.0\n" });
    expect(await latestVersion({ from: "npm", name: "@openai/codex" }, { run, npm: () => "/x/npm" })).toBeNull();
    expect(await latestVersion({ from: "brew", brew: "/b/brew", name: "claude-code", cask: false }, { run })).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("running the update", () => {
  it("runs Claude's `update` on that executable and reads the new version back from the same path", async () => {
    const fake = native(relink);
    expect(await fake.updater()("claude")).toEqual(done("1.0.0", "1.1.0"));
    expect(lines(fake.ran)).toEqual(["x"]);
  });

  it("never runs a program for an install it cannot update, or one that is not there", async () => {
    const home = newHome("claude-blocked"), wrapper = join(home, "bin/claude");
    script(wrapper, `touch '${home}/ran'; echo 1.0.0`);
    expect(await update("claude", { locate: () => wrapper, home })).toMatchObject({ state: "failed", reason: "other" });
    expect(await update("claude", { locate: () => null, home })).toMatchObject({ state: "failed", reason: "notFound" });
    expect(existsSync(join(home, "ran"))).toBe(false);
  });

  it("reports a failed exit with one clean line of the output", async () => {
    const fake = native(() => "echo first; sleep 0.3; printf '\\033[31mError: no permission\\033[0m\\n' >&2; exit 3");
    expect(await fake.updater()("claude")).toEqual({ state: "failed", from: "1.0.0", to: null, reason: "exit", detail: "Error: no permission" });
  });

  it("shows that line without control characters, at most 300 long", async () => {
    const control = native(() => "printf 'Error: a\\007b\\342\\200\\250c\\n' >&2; exit 3");
    expect((await control.updater()("claude")).detail).toBe("Error: a b c");
    const long = native(() => `echo '${"x".repeat(400)}' >&2; exit 3`);
    expect((await long.updater()("claude")).detail).toBe("x".repeat(300));
  });

  it("takes no version from a program that does not start, and says its own error line", async () => {
    const fake = npmCodex(), vendor = realpathSync.native(fake.bin);
    const broken = join(fake.home, "broken");
    script(broken, BROKEN);
    script(join(fake.prefix, "bin/npm"), `cp '${broken}' '${vendor}'; echo 'changed 2 packages'`);
    expect(await update("codex", fake.options)).toEqual({ state: "failed", from: "0.177.3", to: null, reason: "noVersion", detail: BROKEN_SAYS });
  });

  it("installs again over an npm program that no longer starts", async () => {
    const fake = npmCodex();
    script(realpathSync.native(fake.bin), BROKEN);
    expect(await update("codex", fake.options)).toEqual({ state: "done", from: null, to: "0.180.0", reason: null, detail: null });
    expect(lines(fake.ran)).toHaveLength(1);
  });

  it("does not call it a success when the executable Botling runs kept its version", async () => {
    const fake = native(() => "echo 'Successfully updated from 1.0.0 to version 1.1.0'");
    expect(await fake.updater()("claude")).toMatchObject({ state: "failed", reason: "unchanged", detail: "Successfully updated from 1.0.0 to version 1.1.0" });
  });

  it.each(["Claude Code is up to date (1.0.0)", "You're running 1.0.0, which is newer than the stable channel."])("is no failure when Claude had nothing newer to install: %s", async (words) => {
    const fake = native(() => `echo "${words}"`);
    expect(await fake.updater()("claude")).toEqual(done("1.0.0", "1.0.0"));
  });

  it("needs a version it can read, before the update (none is started) and after it", async () => {
    const after = native(({ link: at }) => `rm '${at}'; echo updated`);
    expect(await after.updater()("claude")).toEqual({ state: "failed", from: "1.0.0", to: null, reason: "noVersion", detail: "updated" });
    const home = newHome("claude-mute"), mute = join(home, ".local/share/claude/versions/1.0.0");
    script(mute, `[ "$1" = update ] && touch '${home}/ran'; exit 0`);
    expect(await update("claude", { locate: () => mute, home })).toMatchObject({ state: "failed", reason: "noVersion" });
    expect(existsSync(join(home, "ran"))).toBe(false);
  });

  it("ends the whole process group at the time limit", async () => {
    let pidFile = "";
    const fake = native(({ link: at }) => { pidFile = join(dirname(at), "child"); return `sleep 60 & echo $! > '${pidFile}'; wait`; });
    expect(await fake.updater(1_000)("claude")).toMatchObject({ state: "failed", reason: "timeout" });
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(child, 0)).toThrow();
  }, 20_000);

  it("starts no second update until the timed-out one's process group is gone", async () => {
    const fake = native(() => "exec sleep 60"), run = fake.updater(1_000);
    group.held = true;
    try {
      expect(await run("claude")).toMatchObject({ state: "failed", reason: "timeout" });
      expect(await run("claude")).toMatchObject({ state: "failed", reason: "timeout" });
      expect(lines(fake.ran)).toEqual(["x"]);
    } finally { group.held = false; }
    await run("claude");
    expect(lines(fake.ran)).toEqual(["x", "x"]);
  }, 20_000);

  it("updates an npm Codex with npm, in the prefix it is installed in", async () => {
    const fake = npmCodex();
    expect(await update("codex", fake.options)).toEqual(done("0.177.3", "0.180.0"));
    expect(lines(fake.ran)).toEqual([`install -g --prefix ${fake.prefix} @openai/codex@latest`]);
  });

  it("lets npm find the node beside itself, then the one beside the program", async () => {
    const fake = npmCodex(`echo "$PATH" > "$(dirname "$0")/path"; write 0.180.0`);
    expect(await update("codex", fake.options)).toEqual(done("0.177.3", "0.180.0"));
    expect(lines(join(fake.prefix, "bin/path"))[0]!.split(delimiter).slice(0, 2)).toEqual([join(fake.prefix, "bin"), dirname(fake.bin)]);
  });

  it("keeps the command for that very prefix after an update that was stopped, also when the program is gone", async () => {
    const fake = npmCodex("exec sleep 60");
    const command = `npm i -g --prefix '${fake.prefix}' @openai/codex@latest`;
    const outcome = await update("codex", { ...fake.options, timeoutMs: 1_000 });
    expect(outcome).toMatchObject({ reason: "timeout", command });
    const gone: DoctorCheck = { ...codexCheck, status: "warning", version: null, path: null, fix: "npm i -g @openai/codex@latest" };
    const model = new DoctorModel({ check: async () => [gone] }, () => {}, async () => outcome);
    model.update("codex");
    await vi.waitFor(() => expect(model.view().updates?.codex?.state).toBe("failed"));
    expect(model.view().checks[0]!.fix).toBe(command);
    expect(DoctorView.parse(model.view())).toEqual(model.view());
  }, 20_000);

  it("after a stopped `claude update` keeps a command that works without the program", async () => {
    const home = newHome("claude-npm-timeout"), prefix = join(home, ".npm-global"), bin = join(prefix, "bin/claude");
    const entry = join(prefix, "lib/node_modules/@anthropic-ai/claude-code/cli.js");
    script(entry, `if [ "$1" = update ]; then rm '${bin}'; exec sleep 60; fi; echo 1.0.0`);
    link(entry, bin);
    expect(await update("claude", { locate: () => bin, home, timeoutMs: 1_000 }))
      .toMatchObject({ reason: "timeout", command: `npm i -g --prefix '${prefix}' @anthropic-ai/claude-code@latest` });
    const own = native(() => "exec sleep 60");
    const stopped = await own.updater(1_000)("claude");
    expect(stopped.reason).toBe("timeout");
    expect(stopped.command).toBeUndefined();
  }, 20_000);

  it("fails an npm update that changed nothing, was refused the folder, or ran too long", async () => {
    expect(await update("codex", npmCodex("echo 'changed 2 packages'").options)).toMatchObject({ state: "failed", reason: "unchanged", detail: "changed 2 packages" });
    const refused = npmCodex("printf 'npm error code EACCES\\nnpm error syscall rename\\nnpm error Error: EACCES: permission denied\\nnpm error A complete log of this run can be found in: x.log\\n' >&2; exit 243");
    expect(await update("codex", refused.options)).toMatchObject({ state: "failed", reason: "permission", detail: "npm error Error: EACCES: permission denied" });
    const missing = npmCodex("printf 'npm error code E404\\nnpm error 404 Not Found - GET x\\nnpm error A complete log of this run can be found in: x.log\\n' >&2; exit 1");
    expect(await update("codex", missing.options)).toMatchObject({ state: "failed", reason: "exit", detail: "E404: 404 Not Found - GET x" });
    expect(await update("codex", { ...npmCodex("exec sleep 60").options, timeoutMs: 1_000 })).toMatchObject({ state: "failed", reason: "timeout" });
  }, 20_000);

  it("asks first when work is under way and the update replaces files it is using, and runs on a yes", async () => {
    const fake = npmCodex(), busy = vi.fn(() => ({ workers: 2, turns: 1 }));
    const run = providerUpdater({ ...fake.options, busy });
    expect(await run("codex")).toEqual({ state: "confirm", from: "0.177.3", to: null, reason: null, detail: null, workers: 2, turns: 1 });
    expect(existsSync(fake.ran)).toBe(false);
    expect(busy).toHaveBeenCalledWith("codex");
    expect(await run("codex", true)).toEqual(done("0.177.3", "0.180.0"));
  });

  it("asks for a bot that is only in a turn", async () => {
    const fake = npmCodex();
    expect(await update("codex", { ...fake.options, busy: () => ({ workers: 0, turns: 1 }) })).toMatchObject({ state: "confirm", workers: 0, turns: 1 });
    expect(existsSync(fake.ran)).toBe(false);
  });

  it("asks nothing for Claude's native installer, which keeps the running version's file", async () => {
    const fake = native(relink), busy = vi.fn(() => ({ workers: 5, turns: 5 }));
    expect(await update("claude", { ...fake.options, busy })).toEqual(done("1.0.0", "1.1.0"));
    expect(busy).not.toHaveBeenCalled();
  });

  it("runs one update at a time on one npm prefix", async () => {
    const home = newHome("shared"), log = join(home, "order");
    const fake = npmCodex(`echo codex-start >> '${log}'; sleep 0.5; echo codex-end >> '${log}'; write 0.180.0`, home);
    const entry = join(fake.prefix, "lib/node_modules/@anthropic-ai/claude-code/cli.js");
    script(entry, `if [ "$1" = update ]; then echo claude-start >> '${log}'; echo claude-end >> '${log}'; echo 'Claude Code is up to date'; else echo 1.0.0; fi`);
    const run = providerUpdater({ home, locate: tool => tool === "claude" ? entry : fake.bin });
    const results = await Promise.all([run("codex"), run("claude")]);
    expect(results.map(result => result.state)).toEqual(["done", "done"]);
    expect(lines(log)).toEqual(["codex-start", "codex-end", "claude-start", "claude-end"]);
  });

  it("upgrades a Homebrew cask and reads the new version", async () => {
    const home = newHome("brew-run"), old = join(home, "brew/Caskroom/codex/1.0.0/codex"), next = join(home, "brew/Caskroom/codex/1.1.0/codex"), bin = join(home, "brew/bin/codex");
    script(old, "echo 1.0.0");
    link(old, bin);
    script(join(home, "brew/bin/brew"), `echo "$@" > '${home}/ran'; mkdir -p '${dirname(next)}'; printf '#!/bin/sh\\necho 1.1.0\\n' > '${next}'; chmod +x '${next}'; ln -sfn '${next}' '${bin}'`);
    expect(await update("codex", { locate: () => bin, home })).toEqual(done("1.0.0", "1.1.0"));
    expect(lines(join(home, "ran"))).toEqual(["upgrade --cask codex"]);
  });

  /** A standalone agy at ~/.local/bin/agy whose `update` replaces itself; it records the auto-update switch each call saw. */
  function agy(latest: string | null) {
    const home = newHome("agy-run"), bin = join(home, ".local/bin/agy"), seen = join(home, "seen");
    script(bin, `echo "$1 \${AGY_CLI_DISABLE_AUTO_UPDATE:-unset}" >> '${seen}'; if [ "$1" = update ]; then printf '#!/bin/sh\\necho 1.6.4\\n' > '${bin}.new'; chmod +x '${bin}.new'; mv '${bin}.new' '${bin}'; else echo 1.6.0; fi`);
    const options: UpdaterOptions = { locate: () => bin, home, latest: async () => latest, validate: () => {} };
    return { bin, seen, options };
  }

  it("updates the standalone agy with its own `update`, its auto-update switch off only while asking the version", async () => {
    const fake = agy("1.6.4");
    vi.stubEnv("AGY_CLI_DISABLE_AUTO_UPDATE", "1");
    try { expect(await update("antigravity", fake.options)).toEqual(done("1.6.0", "1.6.4")); }
    finally { vi.unstubAllEnvs(); }
    expect(lines(fake.seen)).toEqual(["--version 1", "update unset"]);
  });

  it("starts no agy update when this one is the newest already", async () => {
    const fake = agy("1.6.0");
    expect(await update("antigravity", fake.options)).toEqual(done("1.6.0", "1.6.0"));
    expect(lines(fake.seen)).toEqual(["--version 1"]);
  });

  it("starts no agy update when the newest version cannot be read or is one Botling does not support", async () => {
    for (const [latest, reason] of [[null, "noLatest"], ["2.0.0", "unsupported"]] as const) {
      const fake = agy(latest);
      expect(await update("antigravity", fake.options)).toMatchObject({ state: "failed", reason });
      expect(lines(fake.seen)).toEqual(["--version 1"]);
    }
  });

  it("fails an agy update whose new program does not pass Botling's check", async () => {
    const fake = agy("1.6.4");
    expect(await update("antigravity", { ...fake.options, validate: () => { throw new Error("not signed by Google LLC"); } }))
      .toMatchObject({ state: "failed", reason: "rejected", detail: "not signed by Google LLC" });
  });
});

const check: DoctorCheck = { tool: "claude", name: "Claude Code", isRequired: true, minimum: "2.1.111", status: "ok", version: "1.0.0", path: "/u/bin/claude", auth: null, latest: "1.1.0", summary: "", fix: null };
const codexCheck: DoctorCheck = { ...check, tool: "codex", name: "Codex", isRequired: false };

describe("the Doctor model's updates", () => {
  it("runs one per program however often it is asked, keeps its state across checks and reads the versions again", async () => {
    const finish: Partial<Record<Tool, () => void>> = {};
    let version = "1.0.0";
    const run = vi.fn((tool: Tool) => new Promise<ProviderUpdate>(resolve => { finish[tool] = () => { version = "1.1.0"; resolve(done("1.0.0", "1.1.0")); }; }));
    const seen: DoctorView[] = [];
    const model = new DoctorModel({ check: async () => [{ ...check, version }, { ...codexCheck, version }] }, view => seen.push(view), run);
    await model.run(false);
    expect(model.update("claude").updates?.claude).toMatchObject({ state: "running", from: "1.0.0" });
    expect(model.update("claude").updates?.claude).toMatchObject({ state: "running" });
    expect((await model.run(true)).updates?.claude).toMatchObject({ state: "running" });
    expect(run).toHaveBeenCalledTimes(1);
    model.update("codex");
    expect(run.mock.calls).toEqual([["claude", false], ["codex", false]]);
    finish.claude!();
    await vi.waitFor(() => expect(model.view().updates?.claude?.state).toBe("done"));
    expect(model.view().updates?.codex?.state).toBe("running");
    finish.codex!();
    await vi.waitFor(() => expect(model.view().updates?.codex?.state).toBe("done"));
    expect(model.view().checks[0]!.version).toBe("1.1.0");
    expect(DoctorView.parse(seen.at(-1))).toEqual(model.view());
    model.update("claude");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("keeps a question for the user and passes the yes on", async () => {
    const run = vi.fn(async (_tool: Tool, confirmed: boolean): Promise<ProviderUpdate> => confirmed ? done("1.0.0", "1.1.0") : { state: "confirm", from: "1.0.0", to: null, reason: null, detail: null, workers: 1, turns: 0 });
    const checks = vi.fn(async () => [codexCheck]);
    const model = new DoctorModel({ check: checks }, () => {}, run);
    model.update("codex");
    await vi.waitFor(() => expect(model.view().updates?.codex).toMatchObject({ state: "confirm", workers: 1 }));
    expect(checks).not.toHaveBeenCalled();
    model.update("codex", true);
    await vi.waitFor(() => expect(model.view().updates?.codex?.state).toBe("done"));
  });

  it("forgets the question on a no, without starting anything", async () => {
    const run = vi.fn(async (): Promise<ProviderUpdate> => ({ state: "confirm", from: "1.0.0", to: null, reason: null, detail: null, workers: 1, turns: 0 }));
    const seen: DoctorView[] = [];
    const model = new DoctorModel({ check: async () => [codexCheck] }, view => seen.push(view), run);
    model.update("codex");
    await vi.waitFor(() => expect(model.view().updates?.codex?.state).toBe("confirm"));
    expect(model.update("codex", false).updates?.codex).toBeUndefined();
    expect(seen.at(-1)).toEqual(model.view());
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("counts an update under way as work a restart would cut off", async () => {
    let finish!: (update: ProviderUpdate) => void;
    const model = new DoctorModel({ check: async () => [check] }, () => {}, () => new Promise<ProviderUpdate>(resolve => { finish = resolve; }));
    model.update("claude");
    expect(model.updatesUnderWay).toBe(1);
    expect(atWork([], undefined, model.updatesUnderWay)).toEqual({ workers: 1, turns: 0 });
    finish(done("1.0.0", "1.1.0"));
    await vi.waitFor(() => expect(model.updatesUnderWay).toBe(0));
  });

  it("turns a thrown update into a failure and lets it be asked again", async () => {
    const run = vi.fn(async (): Promise<never> => { throw new Error("boom"); });
    const model = new DoctorModel({ check: async () => [check] }, () => {}, run);
    model.update("claude");
    await vi.waitFor(() => expect(model.view().updates?.claude).toMatchObject({ state: "failed", reason: "exit", detail: "boom" }));
    model.update("claude");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("marks each check whose install cannot be updated from here", async () => {
    const home = newHome("doctor"), wrapper = join(home, "bin/claude");
    script(wrapper, "echo 1.0.0");
    const run: Run = async (_path, args): Promise<CommandResult> => ({ output: args[0] === "--version" ? "2.1.200" : '{"loggedIn":true}', exitCode: 0, timedOut: false });
    const rows = await new Doctor({ locate: tool => tool === "claude" ? wrapper : null, run, latest: async () => "2.1.300" }).check(true);
    // Its text says updating here could make a second copy: no command is offered that would.
    expect(rows[0]).toMatchObject({ tool: "claude", updateBlocked: "other", latest: "2.1.300", fix: null });
    expect(rows[0]!.updateCommand).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("reads no version from a Codex that does not start, and keeps the command that repairs it", async () => {
    const fake = npmCodex();
    script(realpathSync.native(fake.bin), BROKEN);
    const real: Run = (path, args, timeout) => args[0] === "--version" ? runCommand(path, args, timeout) : Promise.resolve({ output: "Logged in using ChatGPT", exitCode: 0, timedOut: false });
    const rows = await new Doctor({ locate: tool => tool === "codex" ? fake.bin : null, run: real, latest: async () => "0.180.0", home: fake.home }).check(true);
    const command = `npm i -g --prefix '${fake.prefix}' @openai/codex@latest`;
    expect(rows[1]).toMatchObject({ tool: "codex", status: "warning", version: null, latest: "0.180.0", fix: command, updateCommand: command });
  });

  it.skipIf(process.platform === "win32")("gives an npm Codex the command that updates that install", async () => {
    const fake = npmCodex();
    const run: Run = async (_path, args) => ({ output: args[0] === "--version" ? "codex-cli 0.177.3" : "Logged in using ChatGPT", exitCode: 0, timedOut: false });
    const latest = vi.fn(async () => "0.180.0");
    const rows = await new Doctor({ locate: tool => tool === "codex" ? fake.bin : null, run, latest, home: fake.home }).check(true);
    const command = `npm i -g --prefix '${fake.prefix}' @openai/codex@latest`;
    expect(rows[1]).toMatchObject({ tool: "codex", version: "0.177.3", latest: "0.180.0", fix: command, updateCommand: command });
    expect(rows[1]!.updateBlocked).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("offers no `update` of a Claude that does not start to repair it", async () => {
    const fake = native(() => "echo updated");
    const run: Run = async () => ({ output: "Error: broken", exitCode: 1, timedOut: false });
    const rows = await new Doctor({ locate: tool => tool === "claude" ? fake.link : null, run, latest: async () => "1.1.0", home: fake.home }).check(true);
    expect(rows[0]).toMatchObject({ tool: "claude", version: null, latest: "1.1.0", fix: null });
  });

  it("reads no version from an agy whose `--version` fails", async () => {
    const home = newHome("doctor-agy-broken"), own = join(home, ".local/bin/agy");
    script(own, "exit 1");
    const agy = () => ({ saved: own, override: null, effective: own, valid: true, message: "Verified." });
    const run: Run = async () => ({ output: "1.6.0\n", exitCode: 1, timedOut: false });
    const rows = await new Doctor({ locate: () => null, run, latest: async () => "1.6.4", home, agy }).check(true);
    expect(rows[2]).toMatchObject({ tool: "antigravity", version: null });
  });

  it("shows the standalone agy's own version and the newest one, and pins the 1.4.3 runtime", async () => {
    const home = newHome("doctor-agy"), own = join(home, ".local/bin/agy");
    script(own, "echo 1.6.0");
    const status = (effective: string) => () => ({ saved: effective, override: null, effective, valid: true, message: "Verified." });
    const run = vi.fn<Run>(async () => ({ output: "1.6.0\n", exitCode: 0, timedOut: false }));
    const latest = vi.fn(async () => "1.6.4");
    const rows = await new Doctor({ locate: () => null, run, latest, home, agy: status(own) }).check(true);
    expect(rows[2]).toMatchObject({ tool: "antigravity", minimum: "1.5", version: "1.6.0", latest: "1.6.4" });
    expect(run).toHaveBeenCalledWith(own, ["--version"], expect.any(Number), { AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
    const pinned = await new Doctor({ locate: () => null, run, latest, agy: status("/x/agy_acp_server.par") }).check(true);
    expect(pinned[2]).toMatchObject({ version: "1.4.3", latest: null, updateBlocked: "pinned" });
  });

  it("counts the work of one engine: running workers by their engine, and bots in a turn", () => {
    const member = (engine: "claude" | "codex", working: boolean, workers: (string | undefined)[]) =>
      ({ engine, working, subagents: { running: workers.map(worker => ({ runtime: worker ? { engine: worker } : undefined })) } });
    const bots = [{ members: [member("claude", true, [undefined, "codex"]), member("codex", false, [undefined])] }, { members: [member("codex", true, [])] }] as never;
    expect(atWork(bots, "codex")).toEqual({ workers: 2, turns: 1 });
    expect(atWork(bots, "claude")).toEqual({ workers: 1, turns: 1 });
    expect(atWork(bots)).toEqual({ workers: 3, turns: 2 });
  });

  it("is a command of this machine's own window only", () => {
    expect(Command.safeParse({ type: "doctor.update", tool: "codex" }).success).toBe(true);
    expect(Command.safeParse({ type: "doctor.update", tool: "claude", confirmed: true }).success).toBe(true);
    expect(Command.safeParse({ type: "doctor.update", tool: "codex", path: "/tmp/x" }).success).toBe(false);
    expect(Command.safeParse({ type: "doctor.update", tool: "npm" }).success).toBe(false);
    expect(RENDERER_COMMANDS.has("doctor.update")).toBe(true);
    expect(COMMAND_SCOPES["doctor.update"]).toBe("machine");
    expect(COMMAND_ROUTES["doctor.update"]).toMatchObject({ kind: "legacy" });
  });
});

describe.skipIf(process.platform === "win32")("the app's own wiring of updates", () => {
  const opened: Core[] = [];
  afterEach(async () => {
    for (const core of opened.splice(0)) await core.shutdown().catch(() => {});
    agyRuntime.refuses = null;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  function open() {
    const dir = newHome("core");
    mkdirSync(join(dir, "unused-out"), { recursive: true });
    const base = coreProcessOptions({
      env: {
        BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0", BOTLING_ROUTINE_TICK_MS: "0",
        BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      },
      dataDir: dir, outDir: join(dir, "unused-out"), emit: () => {}, log: () => {}, node: null, sealer: null, app: null,
    });
    const core = new Core({ ...base, plugins: null, doctor: Object.assign(new Doctor(), { check: async () => [] }) });
    opened.push(core);
    return core;
  }

  it("asks the bots what is at work before an update that replaces an engine's files", async () => {
    const fake = npmCodex();
    vi.stubEnv("HOME", fake.home);
    vi.stubEnv("BOTLING_CODEX_PATH", fake.bin);
    const core = open();
    core.bots.set("busy", { members: [{ engine: "codex", working: true, subagents: { running: [] } }] } as never);
    try {
      core.doctor.update("codex");
      await vi.waitFor(() => expect(core.doctor.view().updates?.codex).toMatchObject({ state: "confirm", workers: 0, turns: 1 }));
      expect(existsSync(fake.ran)).toBe(false);
    } finally { core.bots.delete("busy"); }
  });

  it("tells the restart question about an update under way", async () => {
    const home = newHome("core-restart"), go = join(home, "go");
    const fake = npmCodex(`while [ ! -f '${go}' ]; do sleep 0.05; done; write 0.180.0`, home);
    vi.stubEnv("HOME", fake.home);
    vi.stubEnv("BOTLING_CODEX_PATH", fake.bin);
    const core = open();
    const asked = () => core.handle({ type: "devInstall.view" }, new AbortController().signal);
    core.doctor.update("codex");
    try { expect(await asked()).toMatchObject({ workers: 1, turns: 0 }); }
    finally { writeFileSync(go, ""); }
    await vi.waitFor(() => expect(core.doctor.view().updates?.codex?.state).toBe("done"), { timeout: 5_000 });
    expect(await asked()).toMatchObject({ workers: 0, turns: 0 });
  });

  it("checks the new agy the way the app checks the one it starts", async () => {
    const home = newHome("core-agy"), bin = join(home, ".local/bin/agy");
    script(bin, `if [ "$1" = update ]; then printf '#!/bin/sh\\necho 1.6.4\\n' > '${bin}.new'; chmod +x '${bin}.new'; mv '${bin}.new' '${bin}'; else echo 1.6.0; fi`);
    vi.stubEnv("HOME", home);
    vi.stubGlobal("fetch", async () => new Response('{"version":"1.6.4"}'));
    agyRuntime.refuses = bin;
    const core = open();
    core.doctor.update("antigravity");
    await vi.waitFor(() => expect(core.doctor.view().updates?.antigravity).toMatchObject({ state: "failed", reason: "rejected", detail: "not signed by Google LLC" }), { timeout: 5_000 });
  });
});
