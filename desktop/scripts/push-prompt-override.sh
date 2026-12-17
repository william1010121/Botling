#!/bin/sh
# Put a per-turn prompt override in place for the running app (no rebuild, no restart; read on the next message while Developer mode is on):
#   desktop/scripts/push-prompt-override.sh graphic-reply my-rule.txt
#   desktop/scripts/push-prompt-override.sh --remove graphic-reply                (the built-in text again)
#   desktop/scripts/push-prompt-override.sh --data-dir <core data folder> graphic-reply my-rule.txt
# See src/core/prompt-arch/prompt-overrides.ts.
set -eu
data="$HOME/Library/Application Support/Botling 3/server"
remove=0
while [ $# -gt 0 ]; do
  case "$1" in
    --data-dir) [ $# -ge 2 ] || { echo "usage: $0 [--data-dir <dir>] [--remove] graphic-reply [<file>]" >&2; exit 2; }; data="$2"; shift 2 ;;
    --remove) remove=1; shift ;;
    *) break ;;
  esac
done
name="${1:-}"
case "$name" in
  graphic-reply) ;;
  *) echo "usage: $0 [--data-dir <dir>] [--remove] graphic-reply [<file>]" >&2; exit 2 ;;
esac
[ -d "$data" ] || { echo "No core data folder at $data (use --data-dir)." >&2; exit 1; }
target="$data/prompt-overrides/$name.txt"
if [ "$remove" = 1 ]; then
  rm -f "$target"
  echo "Removed $target: the built-in text is used from the next message."
  exit 0
fi
src="${2:-}"
[ -f "$src" ] || { echo "No file to push: '$src'." >&2; exit 1; }
mkdir -p "$data/prompt-overrides"
tmp="$target.tmp.$$"
cp "$src" "$tmp"
mv -f "$tmp" "$target"
echo "Pushed $src -> $target (used from the next message while Developer mode is on)."
