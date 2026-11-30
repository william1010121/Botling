# Botling 4 core services

Botling uses Effect 4. Import namespaces from their subpaths, such as
`import * as Effect from "effect/Effect"`. Keep each service in its domain module
with its schemas and errors, then its `Context.Service<Self, Shape>()("botling/core/Name")`,
private `make`, and exported `layer = Layer.effect(Name, make)`. Consumers import the
service module as a namespace, use `yield* Name.Name` or `Name.Name.use(...)`, and compose
`Name.layer` at the application boundary. Use `Name["Service"]` for the interface type.
Resolve service dependencies from context inside `make`. Use pure functions for pure
work and named `Effect.fn("Name.operation")` for reusable effects. Use `fnUntraced` in
per-event hot paths already covered by a span.

## Migrating a module

1. Move the capability to the service. Use `fromPromise((signal) => legacyCall(...), mapError)`
   for existing async I/O and pass the signal where supported. Use `Effect.acquireRelease`
   with a scope or `Effect.acquireUseRelease` for handles. Bind background fibers with
   `Effect.forkScoped`. Preserve the existing retry, cancellation, and authority checks.
2. Use `Schema.TaggedError` for expected failures and `Effect.catchTags` for known recovery
   paths. Keep fields bounded and safe. Store an underlying failure only in
   `cause: Schema.Defect()`. Build messages from safe fields or constants. Keep raw causes,
   arguments, credentials, and contents out of public errors and logs. Never pass a raw
   cause to `Effect.logError` (L-015). Transport handlers
   decode, call a service method, and map failures with `toContractError(error, existingCode)`
   when the wire contract needs it.
3. Keep existing Promise signatures at the migration seam. Use
   `toPromise((input) => Service.use(s => s.operation(input)).pipe(Effect.provide(layer)))`
   for a stateless service from an already-loaded boundary, or call `runPromise(effect)`
   directly. Stateful layers belong in `app-live.ts`, so their resources are acquired
   once. Inspect `Layer.provide` and `Layer.provideMerge` when services share dependencies.
   The shared runtime is created on first use. Core shutdown gives disposal up to three
   seconds. A disposal failure or timeout is logged and the core shutdown result sets the exit code.
4. Keep CLI fast paths and entrypoints free of eager Effect imports. Import `runtime.ts`
   directly on these paths. The `index.ts` barrel eagerly imports the services. Use dynamic
   imports for migrated services at the Promise seam. Keep `ManagedRuntime` and `runPromise` out of service methods, repositories, and
   constructors. [Background task output](../background-work.ts) shows the lazy seam
   and [its service](../background-work-effect.ts) shows scoped file access.
5. In Vitest, run the real service with `runTestEffect(program, layer)` from
   `testing.ts`. Replace external dependencies with test layers. Keep existing public
   API tests and use the Linux test host for the related files.

The base layer supplies Clock, Config (live environment reads), Logger (the existing
core stderr sink, including `Effect.log`), and FileSystem. Clock, Config, and FileSystem
are Botling service names. Alias imports from Effect as `EffectClock`, `EffectConfig`, or
`EffectFileSystem` when using both in one module. Acquire the workspace reader
once from the trusted session root. It keeps the existing bounded, containment-checked
read policy. `writeTrustedFileAtomic` accepts only app-owned paths. Keep path authorities
at their existing boundaries.
