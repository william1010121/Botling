# Effect in Botling core — the rules

Botling uses Effect 4 (import namespaces from subpaths: `import * as Effect from "effect/Effect"`).
There are three ways to write backend code. Do not add a fourth: pick the first one that fits.

1. **Plain code** — the default. Pure sync logic, state-machine transitions, data mapping, and
   straight async/await. Do not wrap synchronous code in `Effect.sync` just for form, and never
   build an Effect in a method only to run it with `runSync` in that same method.
2. **Effect where it pays** — resource lifetimes (`Effect.acquireUseRelease`, `acquireRelease`
   with a scope), ordered shutdown, process supervision (scoped fibers), and `Schedule` for retries
   in new code. Existing users: `background-work-effect.ts` (scoped file handle), `server/store/lifecycle.ts`
   (store acquire/release), `process/ledger.ts` and `process/tree.ts`, `bot/turn-control.ts`.
3. **Narrow interfaces** — dependency injection is a small `interface XHost` holding only what the
   collaborator calls, never the whole `host`. A `Layer` is only for a service with a lifetime.

## One boundary

Code outside this directory enters Effect through `core/effect/runtime.ts` (`runPromise`) or
`bridge.ts` (`fromPromise`, `toPromise`). Do not call `Effect.runPromise`/`runSync` or
`ManagedRuntime` inside classes, repositories, services, or constructors. A plain function that
must not load the shared runtime may run a small program on its own; prefer plain code if the
program has no resource or cancellation in it.

## Validation

Zod at every wire/message boundary. Effect Schema only inside an Effect pipeline (typed errors via
`Schema.TaggedError`). Never both for one message: `protocol/unsub-schema.ts` used to try Effect
Schema first and fall back to Zod; it is Zod only now.

## Writing Effect code

- Reusable effects are named: `Effect.fn("Name.operation")`; `fnUntraced` for per-event hot paths
  already inside a span.
- Existing async I/O: `fromPromise((signal) => legacyCall(...), mapError)`; keep the existing retry,
  cancellation, and authority checks.
- Expected failures are `Schema.TaggedError` with bounded, safe fields; the underlying failure
  only in `cause: Schema.Defect()`. Messages come from constants. Never pass a raw cause to
  `Effect.logError` (L-015). At a contract boundary, map with `toContractError(error, code)`.
- Keep Promise signatures at the seam. A stateless service is run as
  `runPromise(Service.use(s => s.op(x)).pipe(Effect.provide(layer)))`. [Task output](../background-work.ts)
  shows the lazy seam and [its service](../background-work-effect.ts) the scoped file access.
- Fast paths and entrypoints stay free of eager Effect imports: import `runtime.ts` directly
  (not the `index.ts` barrel) and use dynamic imports for services.
- In Vitest, run the real program with `runTestEffect(program, layer)` from `testing.ts`.

## The shared runtime

`app-live.ts` builds the runtime once, on first use. Its only layer is the log sink (`logger.ts`:
Effect's own log output goes to the core stderr sink as single lines). There are no Clock, Config,
or FileSystem services: nothing called them, so they were removed. Add a service layer here only
when a service has a lifetime that must be acquired once. Core shutdown gives disposal up to three
seconds; a disposal failure or timeout is logged and the core shutdown result sets the exit code.
