// The app-server knows which files passed native discovery and which skills are enabled.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { skillFoldersIn } from "../plugins/engine-skills";
import { resolveExecutable } from "../process/executable";
import { processTreeAdapter } from "../process/tree";
import { childEnvironment } from "./runner";

export const codexHome = (env: NodeJS.ProcessEnv, home: string) => resolve(env.CODEX_HOME || join(home, ".codex"));
export const CODEX_SKILLS_LIST = "skills/list";
export const CODEX_SKILLS_MOUNT = "skills/extraRoots/set";

export function codexSkillEntries(result: unknown): unknown[] | null {
  if (!result || typeof result !== "object" || !("data" in result) || !Array.isArray(result.data)) return null;
  return result.data.flatMap(entry => Array.isArray(entry?.skills) ? entry.skills : []);
}

export function codexSharedRoot(roots: readonly string[]): string | undefined {
  return roots.find(root => basename(root) === "common-skills" && !skillFoldersIn(root).next().done);
}

/** Only an enabled native user skill shadows a shared copy. Keep the other shared folders mounted. */
export function codexExtraRoots(roots: readonly string[], common: string, native: unknown): readonly string[] {
  const enabled = new Set((codexSkillEntries(native) ?? []).flatMap(entry => {
    const skill = entry as { name?: unknown; enabled?: unknown; scope?: unknown } | null;
    return typeof skill?.name === "string" && skill.enabled === true && skill.scope === "user" ? [skill.name] : [];
  }));
  const shared = [...skillFoldersIn(common)];
  if (!shared.some(({ name }) => enabled.has(name))) return roots;
  return roots.flatMap(root => root === common ? shared.filter(({ name }) => !enabled.has(name)).map(({ folder }) => folder) : [root]);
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

/** No turns. Codex can generate .system skills at startup, so give it a disposable CODEX_HOME. */
export async function discoverCodexSkills(command: string, roots: readonly string[], env: NodeJS.ProcessEnv = process.env, home = homedir()): Promise<CodexSkillInventory | null> {
  let scratch: string | undefined;
  try {
    const original = codexHome(env, home);
    const profile = scratch = mkdtempSync(join(tmpdir(), "botling-skills-"));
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
    const proc = processTreeAdapter().spawn(resolveExecutable(command, launchEnv), ["app-server", "-c", `log_dir=${JSON.stringify(profile)}`], { env: launchEnv, cwd: profile });
    const child = proc.child;
    const lines = createInterface({ input: child.stdout });
    try {
      return await new Promise<CodexSkillInventory | null>((done) => {
        let native: Set<string> | null = null;
        let bytes = 0;
        const finish = (result: CodexSkillInventory | null) => { clearTimeout(timer); lines.close(); done(result); };
        const timer = setTimeout(() => finish(null), 4_000);
        const send = (method: string, id?: number, params?: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        child.once("error", () => finish(null));
        child.once("close", () => finish(null));
        child.stdin.once("error", () => finish(null));
        child.stderr.resume();
        child.stdout.on("data", chunk => { bytes += chunk.length; if (bytes > 4 * 1024 * 1024) finish(null); });
        lines.on("line", line => {
          let msg;
          try { msg = JSON.parse(line); } catch { finish(null); return; }
          if (msg?.id === 1 && !msg.error) {
            send("initialized");
            send(CODEX_SKILLS_LIST, 2, { cwds: [profile] });
          } else if (msg?.id === 2 && (native = enabledFiles(msg.result))) {
            const common = codexSharedRoot(roots);
            const extraRoots = common ? codexExtraRoots(roots, common, msg.result) : roots;
            if (extraRoots.length) send(CODEX_SKILLS_MOUNT, 3, { extraRoots });
            else finish({ native, mounted: new Set() });
          } else if (msg?.id === 3 && native) {
            if (msg.error) finish({ native, mounted: new Set() });
            else send(CODEX_SKILLS_LIST, 4, { cwds: [profile], forceReload: true });
          } else if (msg?.id === 4 && native) {
            const mounted = enabledFiles(msg.result);
            finish(mounted ? { native, mounted } : null);
          } else if (typeof msg?.id === "number") finish(null);
        });
        send("initialize", 1, { clientInfo: { name: "botling_skills", version: "1" }, capabilities: { experimentalApi: true } });
      });
    } finally { await proc.terminate({ graceMs: 200 }); }
  } catch { return null; }
  finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
}
