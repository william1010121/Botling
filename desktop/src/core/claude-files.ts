// Where Claude Code keeps its files (1.x's ClaudeCodeFiles.swift): the config and project folder names.
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** `$CLAUDE_CONFIG_DIR` (with ~ expanded), else ~/.claude (`configFolder`). */
export function claudeConfigFolder(env: NodeJS.ProcessEnv = process.env): string {
  const given = env.CLAUDE_CONFIG_DIR;
  if (given) return given.startsWith("~/") ? join(homedir(), given.slice(2)) : resolve(given);
  return join(homedir(), ".claude");
}

/** The folder name claude gives a working folder: every character but ASCII letters and digits as `-` (`projectFolderName`). */
export function projectFolderName(folder: string): string {
  return resolve(folder).replace(/[^A-Za-z0-9]/g, "-");
}

/** The current Claude launch can open this session in its own project directory. */
export function hasClaudeTranscript(cwd: string, sessionId: string, env?: NodeJS.ProcessEnv): boolean {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) return false;
  try {
    const file = join(claudeConfigFolder(env), "projects", projectFolderName(realpathSync.native(cwd)), sessionId.toLowerCase() + ".jsonl");
    const transcript = lstatSync(file);
    return transcript.isFile() && transcript.size > 0;
  } catch { return false; }
}
