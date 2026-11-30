#!/usr/bin/env bash
# Puts the defaults (COMMON_SKILLS_DEFAULT in src/core/plugins/engine-skills.ts) into <data dir>/common-skills.
# Botling also seeds the bundled skill on first startup with that skill. The other two come from local installs.
#
#   desktop/scripts/seed-common-skills.sh <data dir> [--dry-run]
#
# <data dir> is the folder that holds settings.json (the real app: "$HOME/Library/Application Support/Botling 3/server").
#   ego-browser      a link to the folder ~/.claude/skills/ego-browser points at (one level: the owner's own link), so its updates flow through
#   clean-flowchart  a copy of the account-synced skill (~/.claude/skills/synced/<id>/clean-flowchart, else the Claude app's own folder): that
#                    path carries an account id and may move, so a link to it would not last
#   crazy-scientist-hillclimb  a copy of the bundled skill in desktop/common-skills
# An entry that is already there is left as it is; delete it first to replace it. Bots pick the change up when their heads next restart.
set -euo pipefail
data="${1:-}"
dry=""
case "${2:-}" in "") ;; --dry-run) dry=1 ;; *) echo "unknown argument: $2" >&2; echo "usage: $0 <data dir> [--dry-run]" >&2; exit 2 ;; esac
[ -n "$data" ] && [ -d "$data" ] || { echo "usage: $0 <data dir> [--dry-run]  (the folder with settings.json)" >&2; exit 2; }
config="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
target="$data/common-skills"
bundled="$(cd "$(dirname "$0")/../common-skills" && pwd)"
do_it() { if [ -n "$dry" ]; then echo "would: $*"; else "$@"; fi; }
[ ! -L "$target" ] || { echo "common-skills: refusing a symlinked folder" >&2; exit 1; }
do_it mkdir -p "$target"

if [ -e "$target/ego-browser" ] || [ -L "$target/ego-browser" ]; then
  echo "ego-browser: already in common-skills, left as it is"
elif [ -f "$config/skills/ego-browser/SKILL.md" ]; then
  # One level only: the link the skill's owner keeps current (a version folder inside the ego app would go stale on its next update).
  real="$config/skills/ego-browser"
  if [ -L "$real" ]; then
    real="$(readlink "$real")"
    # A relative link is relative to the folder it sits in, not to wherever the new link will be.
    case "$real" in /*) ;; *) real="$config/skills/$real" ;; esac
  fi
  do_it ln -s "$real" "$target/ego-browser"
  echo "ego-browser: linked to $real"
else
  echo "ego-browser: no skill at $config/skills/ego-browser, skipped" >&2
fi

if [ -e "$target/clean-flowchart" ] || [ -L "$target/clean-flowchart" ]; then
  echo "clean-flowchart: already in common-skills, left as it is"
else
  src=""
  for candidate in "$config"/skills/synced/*/clean-flowchart "$HOME"/Library/Application\ Support/Claude/local-agent-mode-sessions/skills-plugin/*/*/skills/clean-flowchart; do
    if [ -f "$candidate/SKILL.md" ]; then src="$candidate"; break; fi
  done
  if [ -n "$src" ]; then
    do_it cp -R "$src" "$target/clean-flowchart"
    echo "clean-flowchart: copied from $src"
  else
    echo "clean-flowchart: no account-synced skill found, skipped" >&2
  fi
fi

if [ -e "$target/crazy-scientist-hillclimb" ] || [ -L "$target/crazy-scientist-hillclimb" ]; then
  echo "crazy-scientist-hillclimb: already in common-skills, left as it is"
else
  do_it mkdir "$target/crazy-scientist-hillclimb"
  do_it cp -n "$bundled/crazy-scientist-hillclimb/SKILL.md" "$target/crazy-scientist-hillclimb/SKILL.md"
fi
