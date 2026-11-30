import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agySkillSources } from "../plugins/engine-skills";

function copySkillTree(src: string, dest: string, visited: Set<string>) {
  let real: string;
  try { real = realpathSync.native(src); } catch { return; }
  if (visited.has(real)) return;
  visited.add(real);
  try {
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const from = join(src, entry.name);
      const to = join(dest, entry.name);
      let st;
      try { st = statSync(from); } catch { continue; }
      if (st.isDirectory()) copySkillTree(from, to, visited);
      else if (st.isFile()) writeFileSync(to, readFileSync(from), { mode: (st.mode & 0o100) ? 0o700 : 0o600 });
    }
  } finally {
    visited.delete(real);
  }
}

/**
 * The plugins' skills for an app-owned profile (engine-skills.ts): `<home>/config/skills/<skill>`, where ACP 1.4.3's
 * `resolve_skills_paths` scans one level deep and `make_safe_view_file` checks realpath containment inside `GEMINI_HOME`
 * (so each skill folder is materialized as real files rather than an escaping symlink, and any legacy `skills.json` is
 * removed). Rebuilt at every head and worker start; no skills: the folder is removed so nothing stale stays behind.
 */
export function writeAgySkills(home: string, roots: readonly string[]) {
  const configDir = join(home, "config");
  const skillsDir = join(configDir, "skills");
  rmSync(join(configDir, "skills.json"), { force: true });
  if (!roots.length) { rmSync(skillsDir, { recursive: true, force: true }); return; }
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const staging = join(configDir, `.skills-staging-${randomUUID()}`);
  try {
    let copying = false;
    for (const { name, folder } of agySkillSources(roots, (root) => root)) {
      if (!copying) mkdirSync(staging, { mode: 0o700 });
      copying = true;
      copySkillTree(folder, join(staging, name), new Set<string>());
    }
    rmSync(skillsDir, { recursive: true, force: true });
    if (copying) renameSync(staging, skillsDir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
