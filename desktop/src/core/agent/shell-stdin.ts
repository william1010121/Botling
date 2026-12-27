// Claude Code gives a Bash command /dev/null as stdin, except when the command holds a heredoc or an input redirect of
// its own (`cat </dev/null; ls`): then the rest of it has an open socket on fd 0 (2.1.358), and whatever later reads it
// (eza under a user's `ls` alias) hangs until the call times out and goes to the background for good. The CLI runs the
// CLAUDE_ENV_FILE script in each command's shell before the command, so one `exec` there ends stdin for all of it; the
// command's own heredocs, pipes and redirects still replace it. The command the user sees and the permission rules match
// is unchanged.
//
// The same script drops a user's `ls` and `ll` aliases: with no path, eza reads names from a stdin that is not a
// terminal, so on an ended one a bare `ls` prints nothing and a bot takes the folder for empty. `ll` becomes `ls -l`
// rather than "command not found". It runs after the shell snapshot, and only in Claude Code's command shells.
import { join } from "node:path";
import { writeFileAtomic } from "../durable/atomic";
import { ignore } from "../error-text";

let file: string | null = null;

/**
 * Writes the script in the app's data folder; every claude this process starts from then on runs it. A failed write
 * (full disk, read-only folder) loses only this: it does not stop the start.
 */
export function closeShellStdin(dataDir: string): void {
  const path = join(dataDir, "claude-shell-env.sh");
  file = null;
  try {
    writeFileAtomic(path, "exec </dev/null\nunalias ls 2>/dev/null || true\nalias ll='ls -l'\n");
    file = path;
  } catch (error) {
    ignore("shell-stdin: write claude-shell-env.sh", error);
  }
}

/** The script to name in CLAUDE_ENV_FILE; null before `closeShellStdin`. */
export const shellEnvFile = (): string | null => file;
