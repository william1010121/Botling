# Hourly prune of server.db

`bench.ts` builds a synthetic server.db (no user data), then runs the prune of a base commit and this checkout's on two
copies of it: writer batch times, total time, the delay a small write sees meanwhile, and a digest of what is left (the
two must match). It runs under vitest on the Linux test host; put this wrapper in `desktop/test/unit/zz-prune-bench.test.ts`
(not kept in the tree), commit, and run it with `desktop/scripts/remote-test.sh <sha> test/unit/zz-prune-bench.test.ts`:

```ts
import { it } from "vitest";
import { bench } from "../../../bench/prune/bench";
import { desktop } from "../helpers";

it("prune bench", () => bench("1468d0f39", desktop), 600_000);
```
