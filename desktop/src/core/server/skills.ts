// Settings → Skills inside the core (skills-service.ts has the logic and no `Core`): hands the service the bots and the plugins' skill folders,
// and keeps its clock (pending edits that wait for idle) with the core's own life: resumed at start, stopped at close.
import type { Core } from "../server";
import { Layout } from "../store/workspace";
import { SkillsService } from "../skills-service";

export class CoreSkills {
  readonly service: SkillsService;
  constructor(private readonly host: Core) {
    const options = host.options;
    this.service = new SkillsService({
      dataDir: options.dataDir,
      settingsFile: Layout.settings(options.dataDir),
      bots: () => [...host.bots.values()].map((bot) => ({ id: bot.profile.id, name: bot.profile.name, folder: bot.profile.folder, parent: bot.profile.parent ?? null, role: bot.profile.role, working: bot.working })),
      pluginRoots: () => host.plugins.registry.skillRoots().map(({ plugin, root }) => ({ plugin, root })),
      // A bot looks at its stamp (the plugins', common and special skills): one that differs restarts once it is free, in the same session.
      changed: () => { for (const bot of host.bots.values()) bot.reloadPlugins(); },
      log: (line) => host.log(line),
    });
  }
}
