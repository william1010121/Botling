// The window's side of the commands that run this app again (Maintainer's component shot and plugin check), put into the
// environment it gives the core. botlingd writes its own (main-v3/main.ts `setPackagedSelfCommands`).
import { sandboxFlags, selfShotCommand, shellQuote } from "../core/shot-command";

export interface WindowSelf {
  execPath: string;
  /** The app folder in a development build, else nothing. */
  appArgs: readonly string[];
  /** A shot process, and a second launch (no single-instance lock; its module still runs on after
   *  app.quit()): neither may write the script. */
  noFiles: boolean;
  /** Where the shot script may go (`shotWrapperDirs`). */
  dirs: readonly string[];
  argv?: readonly string[];
}

export function setWindowSelfCommands(env: Record<string, string | undefined>, { execPath, appArgs, noFiles, dirs, argv }: WindowSelf): void {
  const self = ["env -u ELECTRON_RUN_AS_NODE", ...[execPath, ...appArgs].map(shellQuote), ...sandboxFlags(argv)].join(" ");
  // A path to a script that runs it (core/shot-command.ts): a bot's zsh would not split a command held in a variable.
  env.BOTLING_SHOT_COMMAND ??= noFiles ? `${self} --component-shot` : selfShotCommand(execPath, appArgs, dirs, argv);
  // And its plugin check (1.x: "'<botling>' --check-plugin"); a packaged build cannot run Electron as Node.
  env.BOTLING_CHECK_COMMAND ??= `${self} --check-plugin`;
  // The app itself, for the commands shipped plugins give the bots (`agentCommands`; a guide stays in its plugin, outside app.asar).
  env.BOTLING_APP_COMMAND ??= self;
}
