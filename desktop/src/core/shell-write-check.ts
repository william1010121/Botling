// Best-effort shell command write detector: reads a command as words and catches plain ways to write a guarded path
// (redirection, rm/mv/cp/touch/mkdir/tee/…, sed -i, git checkout/restore/rm/mv, find -delete, xargs, one-line
// interpreters, `sh -c`), following `cd` within the command. Used by site-tools-guard.ts.

import { basename, join, resolve } from "node:path";

const SEPARATORS = new Set([";", "&&", "||", "|", "&", "\n"]);
/** Commands that change every path they are given. */
const WRITES_ANY = new Set(["rm", "rmdir", "unlink", "touch", "mkdir", "truncate", "shred", "chmod", "chown", "chgrp", "tee", "mv", "mkfifo", "srm"]);
/** Commands that change only their destination (the last path, or `-t dir`). */
const WRITES_LAST = new Set(["cp", "ln", "install", "rsync", "scp", "ditto"]);
const IN_PLACE = new Set(["sed", "gsed", "perl", "ruby"]);
const GIT_WRITES = new Set(["checkout", "restore", "rm", "mv", "apply", "clean", "reset", "stash", "switch", "am", "cherry-pick", "revert", "merge", "pull", "rebase"]);
const INTERPRETERS = /^(python[0-9.]*|node|deno|bun|ruby|perl|php|osascript)$/;
const WRAPPERS = new Set(["sudo", "env", "command", "builtin", "exec", "nohup", "time", "nice", "doas", "caffeinate"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const WRITE_WORDS = /write|unlink|rmSync|rmdir|\brm\b|rename|mkdir|appendFile|copyFile|truncate|open\([^)]*,\s*['"][wax+]/;

interface Word { text: string; redirect?: boolean }

/**
 * Whether a shell command clearly writes a path `inside` says is guarded (`here` is the folder the command is in at
 * that point, following `cd`). `mention` finds the guarded folder in a one-line interpreter's code.
 */
export function shellWritesUnder(command: string, cwd: string, inside: (path: string, here: string) => boolean, mention: RegExp | null = null, depth = 0): boolean {
  if (depth > 3) return false;
  let here = resolve(cwd);
  const guarded = (path: string) => inside(path, here);
  const pipelines = segments(tokens(command));
  for (const pipeline of pipelines) {
    const mentions = pipeline.some((words) => words.some((w) => !w.redirect && guarded(w.text)));
    for (const words of pipeline) {
      if (words.some((w) => w.redirect && guarded(w.text))) return true;
      const args = words.filter((w) => !w.redirect).map((w) => w.text);
      while (args.length && (WRAPPERS.has(basename(args[0]!)) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0]!))) args.shift();
      const name = args.length ? basename(args[0]!) : "";
      const rest = args.slice(1);
      const paths = rest.filter((a) => !a.startsWith("-"));
      if (name === "cd") { const to = paths[0]; here = to ? resolve(here, expandHome(to)) : here; continue; }
      if (WRITES_ANY.has(name) && paths.some(guarded)) return true;
      if (WRITES_LAST.has(name)) {
        const target = optionValue(rest, ["-t", "--target-directory"]) ?? paths.at(-1);
        if (target && guarded(target)) return true;
      }
      if (IN_PLACE.has(name) && rest.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place")) && paths.some(guarded)) return true;
      if (name === "dd" && rest.some((a) => a.startsWith("of=") && guarded(a.slice(3)))) return true;
      if (name === "git" && rest.some((a) => GIT_WRITES.has(a)) && paths.some(guarded)) return true;
      if (name === "find" && paths.some(guarded) && (rest.includes("-delete")
        || (rest.some((a) => a === "-exec" || a === "-execdir") && rest.some((a) => WRITES_ANY.has(basename(a)) || IN_PLACE.has(basename(a)))))) return true;
      if ((name === "tar" || name === "bsdtar") && rest.some((a) => /^-?[a-zA-Z]*x/.test(a))) {
        const into = optionValue(rest, ["-C", "--directory"]);
        if (into ? guarded(into) : guarded(here)) return true;
      }
      if (name === "unzip" && (() => { const d = optionValue(rest, ["-d"]); return !!d && guarded(d); })()) return true;
      if (name === "xargs" && mentions && rest.some((a) => WRITES_ANY.has(basename(a)) || WRITES_LAST.has(basename(a)) || IN_PLACE.has(basename(a)))) return true;
      if (SHELLS.has(name) || name === "eval") {
        const script = name === "eval" ? rest.join(" ") : optionValue(rest, ["-c"]);
        if (script && shellWritesUnder(script, here, inside, mention, depth + 1)) return true;
      }
      if (INTERPRETERS.test(name)) {
        const code = optionValue(rest, ["-c", "-e", "-p", "--eval", "--print"]);
        if (code && mention?.test(code) && WRITE_WORDS.test(code)) return true;
      }
    }
  }
  return false;
}

/** The value after one of `flags` ("-C dir", "-Cdir", "--directory=dir"). */
function optionValue(args: readonly string[], flags: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    for (const flag of flags) {
      if (arg === flag) return args[i + 1];
      if (flag.startsWith("--") && arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      if (!flag.startsWith("--") && arg.startsWith(flag) && arg.length > flag.length && flag !== "-c" && flag !== "-e" && flag !== "-p") return arg.slice(flag.length);
    }
  }
  return undefined;
}

/** Words of a command, with quotes removed; a redirection's target is marked; separators are words of their own. */
function tokens(command: string): (Word | string)[] {
  const out: (Word | string)[] = [];
  let word = "", quoted = false, redirect = false;
  const end = () => {
    if (word || quoted) { out.push({ text: word, ...(redirect ? { redirect: true } : {}) }); redirect = false; }
    word = ""; quoted = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\" && i + 1 < command.length) { word += command[++i]; continue; }
    if (c === "'") { const close = command.indexOf("'", i + 1); const stop = close < 0 ? command.length : close; word += command.slice(i + 1, stop); quoted = true; i = stop; continue; }
    if (c === "\"") {
      let j = i + 1;
      for (; j < command.length && command[j] !== "\""; j++) { if (command[j] === "\\" && j + 1 < command.length) j++; }
      word += command.slice(i + 1, j).replace(/\\(.)/g, "$1"); quoted = true; i = j; continue;
    }
    if (c === " " || c === "\t") { end(); continue; }
    if (c === "\n" || c === ";") { end(); out.push("\n"); continue; }
    if (c === "&" || c === "|") {
      if (c === "&" && command[i + 1] === ">") { end(); redirect = true; i += command[i + 2] === ">" ? 2 : 1; continue; }
      end();
      if (command[i + 1] === c) { out.push(c + c); i++; } else out.push(c);
      continue;
    }
    if (c === ">") {
      if (/^\d+$/.test(word)) word = ""; // "2>file"
      end();
      if (command[i + 1] === ">" || command[i + 1] === "|") i++;
      if (command[i + 1] === "&") { i++; continue; } // "2>&1": a descriptor, not a file
      redirect = true;
      continue;
    }
    if (c === "<") { end(); continue; }
    word += c;
  }
  end();
  return out;
}

/** Pipelines (split at ; && || & and newlines), each a list of commands (split at |), each a list of words. */
function segments(all: (Word | string)[]): Word[][][] {
  const pipelines: Word[][][] = [[[]]];
  for (const token of all) {
    if (typeof token === "string") {
      if (token === "|") pipelines.at(-1)!.push([]);
      else if (SEPARATORS.has(token)) pipelines.push([[]]);
      continue;
    }
    pipelines.at(-1)!.at(-1)!.push(token);
  }
  return pipelines;
}

function expandHome(path: string): string {
  if (path === "~" || path.startsWith("~/")) return join(process.env.HOME ?? "~", path.slice(1));
  return path;
}
