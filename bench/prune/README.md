# Hourly prune of server.db

`bench.ts` builds a synthetic server.db (no user data) and runs the prune on a copy of it: writer batch times, total
time, the delay a small write sees meanwhile, and a digest of what is left. `run.sh <base-commit>` does it for the base
commit's code and this checkout's on the same database; the two digests must match. Run it on the Linux test host, never
on the Mac, in a checkout with its dependencies linked (`desktop/scripts/link-deps.sh`). Results go to `data/`.
