// The app-server knows which files passed native discovery and which skills are enabled.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { HILLCLIMB_SKILL } from "../plugins/engine-skills";
import { resolveExecutable } from "../process/executable";
import { processTreeAdapter, type ProcessTreeAdapter } from "../process/tree";
import { JsonRpcPeer, stdioTransport } from "./jsonrpc-peer";
import { childEnvironment } from "./runner";

export const codexHome = (env: NodeJS.ProcessEnv, home: string) => resolve(env.CODEX_HOME || join(home, ".codex"));
// The probe reads a skill inventory; one line past 4 MiB is not one.
const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const CODEX_SKILLS_LIST = "skills/list";
export const CODEX_SKILLS_MOUNT = "skills/extraRoots/set";

export function codexSkillEntries(result: unknown): unknown[] | null {
  if (!result || typeof result !== "object" || !("data" in result) || !Array.isArray(result.data)) return null;
  return result.data.flatMap(entry => Array.isArray(entry?.skills) ? entry.skills : []);
}

export function codexSharedRoot(roots: readonly string[]): string | undefined {
  return roots.find(root => basename(root) === "common-skills" && existsSync(join(root, HILLCLIMB_SKILL, "SKILL.md")));
}

/** An enabled personal Hillclimb overrides the bundled Hillclimb. Other roots keep their existing order. */
export function codexExtraRoots(roots: readonly string[], common: string, native: unknown): readonly string[] {
  const nativeHillclimb = (codexSkillEntries(native) ?? []).some(entry => {
    const skill = entry as { name?: unknown; enabled?: unknown; scope?: unknown } | null;
    return skill?.name === HILLCLIMB_SKILL && skill.enabled === true && skill.scope === "user";
  });
  if (!nativeHillclimb) return roots;
  try {
    const siblings = readdirSync(common).sort().flatMap(name => {
      if (name.startsWith(".") || name === HILLCLIMB_SKILL) return [];
      const path = join(common, name);
      try { return statSync(path).isDirectory() ? [path] : []; } catch { return []; }
    });
    return roots.flatMap(root => root === common ? siblings : [root]);
  } catch { return roots; }
}

export interface CodexSkillInventory {
  native: ReadonlySet<string>;
  mounted: ReadonlySet<string>;
}

function enabledFiles(result: unknown): Set<string> | null {
  const entries = codexSkillEntries(result);
  if (!entries) return null;
  return new Set(entries.flatMap(entry => {
    const skill = entry as { enabled?: unknown; path?: unknown; scope?: unknown } | null;
    return skill?.enabled === true && skill.scope === "user" && typeof skill.path === "string" && isAbsolute(skill.path) ? [skill.path] : [];
  }));
}

interface ProbeOptions {
  timeoutMs?: number;
  scratchDir?: string;
  spawn?: ProcessTreeAdapter["spawn"];
}

/** No turns. Codex can generate .system skills at startup, so give it a disposable CODEX_HOME. */
export async function discoverCodexSkills(command: string, roots: readonly string[], env: NodeJS.ProcessEnv = process.env, home = homedir(), options: ProbeOptions = {}): Promise<CodexSkillInventory | null> {
  let scratch: string | undefined;
  try {
    const original = codexHome(env, home);
    const profile = scratch = mkdtempSync(join(options.scratchDir ?? tmpdir(), "botling-skills-"));
    const skills = join(profile, "skills");
    mkdirSync(skills);
    try {
      for (const name of readdirSync(join(original, "skills"))) {
        if (!name.startsWith(".")) symlinkSync(join(original, "skills", name), join(skills, name), "dir");
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { copyFileSync(join(original, "config.toml"), join(profile, "config.toml")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    // Keep CLI-generated state in the disposable directory. cwd excludes project-specific skills/config.
    const launchEnv = childEnvironment({ ...env, HOME: home, CODEX_HOME: profile, CODEX_SQLITE_HOME: profile });
    const adapter = processTreeAdapter();
    const spawn = options.spawn ?? adapter.spawn.bind(adapter);
    const proc = spawn(resolveExecutable(command, launchEnv), ["app-server", "-c", `log_dir=${JSON.stringify(profile)}`], { env: launchEnv, cwd: profile });
    const child = proc.child;
    try {
      return await new Promise<CodexSkillInventory | null>((done) => {
        let native: Set<string> | null = null;
        let settled = false;
        const finish = (result: CodexSkillInventory | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          peer.close("finished");
          done(result);
        };
        const timer = setTimeout(() => finish(null), options.timeoutMs ?? 4_000);
        // Garbage, an over-cap line or a reply nobody asked for means the probe failed: never a default inventory.
        const peer = new JsonRpcPeer(stdioTransport(child), {
          maxLineBytes: MAX_LINE_BYTES,
          onOversize: () => finish(null),
          onMalformed: () => finish(null),
          onUnmatched: msg => { if (typeof msg.id === "number") finish(null); },
        });
        child.once("error", () => finish(null));
        child.once("close", () => finish(null));
        child.stdin.once("error", () => finish(null));
        child.stderr.resume();
        // Each step is sent from the callback of the one before, in the order the replies are read.
        peer.requestWith("initialize", { clientInfo: { name: "botling_skills", version: "1" }, capabilities: { experimentalApi: true } }, {}, (error) => {
          if (error) { finish(null); return; }
          peer.notify("initialized");
          peer.requestWith(CODEX_SKILLS_LIST, { cwds: [profile] }, {}, (listError, listed) => {
            if (listError || !(native = enabledFiles(listed))) { finish(null); return; }
            const common = codexSharedRoot(roots);
            const extraRoots = common ? codexExtraRoots(roots, common, listed) : roots;
            if (!extraRoots.length) { finish({ native, mounted: new Set() }); return; }
            peer.requestWith(CODEX_SKILLS_MOUNT, { extraRoots }, {}, (mountError) => {
              if (mountError) { finish({ native: native!, mounted: new Set() }); return; }
              peer.requestWith(CODEX_SKILLS_LIST, { cwds: [profile], forceReload: true }, {}, (reloadError, reloaded) => {
                const mounted = reloadError ? null : enabledFiles(reloaded);
                finish(mounted ? { native: native!, mounted } : null);
              });
            });
          });
        });
      });
    } finally { await proc.terminate({ graceMs: 200 }); }
  } catch { return null; }
  finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
}
