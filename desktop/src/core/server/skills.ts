// Settings → Skills inside the core (skills-service.ts has the logic and no `Core`): hands the service the bots and the plugins' skill folders,
// and keeps its clock (pending edits that wait for idle) with the core's own life: resumed at start, stopped at close.
import type { Core } from "../server";
import { Layout } from "../store/workspace";
import { SkillsService } from "../skills-service";

/**
 * Whether a bot is at work for Settings → Skills (what "running" and "idle" mean there): a turn of any of its heads (a partner head is not in the
 * core's bot list of its own), or a subagent of any of them still running, the way the bot's row counts them.
 */
export function botAtWork(bot: { members: readonly { working: boolean; subagents: { running: readonly unknown[] } }[] }): boolean {
  return bot.members.some((member) => member.working || member.subagents.running.length > 0);
}

/** What `CoreSkills` borrows from `Core`: exactly these members (`Core` passes itself; the type is the narrow interface). */
export type SkillsHost = Readonly<Pick<Core, "bots" | "log" | "options" | "plugins" | "skillPlace">>;

export class CoreSkills {
  readonly service: SkillsService;
  constructor(host: SkillsHost) {
    const options = host.options;
    this.service = new SkillsService({
      dataDir: options.dataDir,
      settingsFile: Layout.settings(options.dataDir),
      bots: () => [...host.bots.values()].map((bot) => ({ id: bot.profile.id, name: bot.profile.name, folder: bot.profile.folder, parent: bot.profile.parent ?? null, role: bot.profile.role, working: botAtWork(bot) })),
      pluginRoots: () => host.plugins.registry.skillRoots().map(entry => {
        const engineRoot = host.skillPlace(entry.plugin, entry.root, false);
        return { ...entry, root: entry.claude ? entry.root : engineRoot, engineRoot };
      }),
      codex: options.skills?.codex,
      // A bot looks at its stamp (the plugins', common and special skills): one that differs restarts once it is free, in the same session.
      changed: () => { for (const bot of host.bots.values()) bot.reloadPlugins(); },
      log: (line) => host.log(line),
    });
  }
}
