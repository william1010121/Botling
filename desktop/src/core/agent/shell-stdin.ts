// Claude Code gives a Bash command /dev/null as stdin, except when the command holds a heredoc: then fd 0 is an open
// socket (2.1.358), and whatever later reads it (eza under a user's `ls` alias) hangs until the call times out and goes
// to the background for good. The CLI runs the CLAUDE_ENV_FILE script in each command's shell before the command, so
// one `exec` there ends stdin for all of it; the command's own heredocs, pipes and redirects still replace it. The
// command the user sees and the permission rules match is unchanged.
import { join } from "node:path";
import { writeFileAtomic } from "../durable/atomic";

let file: string | null = null;

/** Writes the script in the app's data folder; every claude this process starts from then on runs it. */
export function closeShellStdin(dataDir: string): void {
  const path = join(dataDir, "claude-shell-env.sh");
  writeFileAtomic(path, "exec </dev/null\n");
  file = path;
}

/** The script to name in CLAUDE_ENV_FILE; null before `closeShellStdin`. */
export const shellEnvFile = (): string | null => file;
