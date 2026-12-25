// Claude Code asks about some commands even with permissions bypassed (`decision_reason_type: "safetyCheck"`). With
// the user's full permission on, the removal checks are answered without a card (user decision 2026-12-24): a
// dangerous removal goes back to the model to be rewritten, a command the check merely cannot read runs. The reasons
// are claude's own words (read from 2.1.357): any other wording, or any other check, keeps the card.

export type RemovalCheck = "dangerous" | "unread";

/** The check found nothing dangerous: it could not read the command far enough to say. */
const UNREAD: readonly RegExp[] = [
  /^Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal\./,
  /^Dangerous rm(?:dir)? operation not ruled out\b/,
  /^This command could not be (?:fully )?checked for dangerous rm operations:/,
  /^Checking this command took too long, and it may remove files\./,
  /^This shell -c script runs rm and could not be checked\b/,
  /^This command passes a shell -c script that runs rm, and Claude Code could not check the script for dangerous removals\./,
  /^This command holds too many nested command substitutions to analyze for catastrophic removals\./,
];

/** A removal whose target is, or may turn out to be, a root, home, system or working folder. */
const DANGEROUS = /^Dangerous rm(?:dir)? operation (?:on|in|detected)\b/;

/** What claude's removal check says of a command; null: not one of its removal reasons the app knows. */
export function removalCheck(reason: string): RemovalCheck | null {
  if (UNREAD.some((pattern) => pattern.test(reason))) return "unread";
  return DANGEROUS.test(reason) ? "dangerous" : null;
}

/** What the model reads when a dangerous removal is sent back. */
export function sentBackWords(reason: string): string {
  return `Claude Code's safety check stopped this command: ${reason}\n\nNo one was asked about it. Rewrite the command so `
    + `the removal cannot reach the wrong place (guard a variable as \${VAR:?}, or use a literal path), then run it again.`;
}

/** The commands sent back in each turn (a head's, by its turn) or run (a worker's): the second time gets the card. */
export class SentBack {
  private turns = new WeakMap<object, Set<string>>();
  private workers = new Map<string, { run: string; commands: Set<string> }>();

  /** Whether `command` was sent back already there; if not, it is noted as sent back now. */
  again(where: object | { worker: string; run: string }, command: string): boolean {
    let commands: Set<string>;
    if ("worker" in where) {
      let entry = this.workers.get(where.worker);
      if (entry?.run !== where.run) this.workers.set(where.worker, entry = { run: where.run, commands: new Set() });
      commands = entry.commands;
    } else {
      commands = this.turns.get(where) ?? new Set();
      this.turns.set(where, commands);
    }
    if (commands.has(command)) return true;
    commands.add(command);
    return false;
  }
}
