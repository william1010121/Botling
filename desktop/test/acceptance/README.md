# Botling 3 M1 latency acceptance harness

Test-only harness for the M1 latency check (acceptance check 6). It runs the **built** botlingd (`out/server/main.cjs`)
with the fake engine (`test/fixtures/fake-claude.mjs`) and no window, under plain Node or Electron as Node
(`ELECTRON_RUN_AS_NODE=1`). It is not part of `npm run test:unit` or `test:changed` (it lives outside `test/unit/` and
uses its own vitest config).

```sh
cd desktop
npm run build                       # once; never while the harness runs (the build replaces out/)
npx vitest run --config test/acceptance/vitest.config.mts test/acceptance/latency.test.ts
```

It writes a JSON report to `$V3_ACCEPT_REPORT_DIR` (default: `<os tmp>/botling-v3-accept`) and deletes its temp data.
Its server.db goes under the OS temp folder (the internal disk) on purpose.

| Check | File | What it measures | Knobs |
|---|---|---|---|
| 6 latency | `latency.test.ts` (+ `commit-timer.cjs` preload) | commit p50/p95/p99 on the internal disk at several command rates, ack delay, load; live frames per second per connection with several bots streaming | `V3_ACCEPT_RATES` (20,100,250,500), `V3_ACCEPT_PHASE_MS` (8000) |

`V3_ACCEPT_RUNTIME=electron` runs botlingd under Electron as Node instead of plain Node. (The knobs are not named
`BOTLING_*` because `test/setup-env.ts` clears those.) Typical duration on a loaded machine: about 1 min.

The other M1 checks (crash botlingd, window independence, crash mid-turn, exports, content path) were removed; the unit
tests that cover them: `test/unit/server-store-crash.test.ts`, `server-effects-crash.test.ts`,
`server-interrupted-line.test.ts`, `main-v3-adapter.test.ts`, `fe-link-unsettled*.test.ts`, `server-exports.test.ts`,
`server-content.test.ts`, `server-content-crash.test.ts`, `main-v3-content-protocol.test.ts`.
