# Phone list bench

What the phone agent's reads cost botlingd. Both benches are skipped unless `LIST_BENCH=1` and run on the Linux test
host only (in `desktop/`, after `npm run build`):

```
LIST_BENCH=1 npx vitest run test/unit/remote-list-bench.test.ts test/unit/remote-list-replay.test.ts
```

- `remote-list-bench`: a core with data shaped like a busy host (76 bots, 25 workers each); one `botsOnly` read's time,
  bytes per field and CPU self time.
- `remote-list-replay`: one minute of measured phone traffic through the gateway and the daemon link; reads and bytes
  by command. It runs unchanged on the commit before, for the "before" figures.
