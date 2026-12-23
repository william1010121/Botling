#!/bin/sh
# On the Linux test host, from a checkout with its dependencies linked: run.sh <base-commit>
# Builds bench.ts against the base commit's sources and against this checkout's, and runs both on copies of one database.
set -eu
base=$1
root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d "$root/desktop/.bench-prune.XXXXXX")
trap 'git -C "$root" worktree remove --force "$tmp/base" 2>/dev/null || true; rm -rf "$tmp"' EXIT
git -C "$root" worktree add -q --detach "$tmp/base" "$base"
ln -s "$root/desktop/node_modules" "$tmp/base/desktop/node_modules"
mkdir -p "$tmp/base/bench/prune" && cp "$root/bench/prune/bench.ts" "$tmp/base/bench/prune/"
bundle() { "$root/desktop/node_modules/.bin/esbuild" "$1/bench/prune/bench.ts" --bundle --platform=node --format=cjs --log-level=error --outfile="$2"; }
bundle "$tmp/base" "$tmp/before.js"
bundle "$root" "$tmp/after.js"
node "$tmp/after.js" build "$tmp/seed.db"
uptime
timeout 600 node "$tmp/before.js" before "$tmp/seed.db" "$tmp/before.db" || echo "BENCH before did not finish"
timeout 600 node "$tmp/after.js" after "$tmp/seed.db" "$tmp/after.db" || echo "BENCH after did not finish"
uptime
