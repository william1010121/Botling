import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { fromPromise } from "../effect/from-promise";
import type { HostProcess } from "./host-client";

/** Protocol timers must not keep a detached daemon or a CLI invocation alive. */
export function sleepUnref(ms: number): Effect.Effect<void> {
  return Effect.callback((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms);
    timer.unref?.();
    return Effect.sync(() => clearTimeout(timer));
  });
}

interface Pending {
  readonly reply: Deferred.Deferred<unknown, Error>;
  readonly plugin: string | null;
  readonly method: string;
}

/** One process generation owns its transport and all outstanding requests. */
export class HostConnection {
  private readonly pending = new Map<number, Pending>();
  private open = true;

  private constructor(
    readonly process: HostProcess,
    private readonly scope: Scope.Closeable,
    private readonly terminate: Effect.Effect<void>,
  ) {}

  get connected() { return this.open; }

  static readonly acquire = Effect.fn("PluginHost.connect")(function* (
    launch: () => HostProcess,
    onGone: (pid: number) => void,
    confirmationTimeout?: number,
  ) {
    const scope = yield* Scope.make();
    const { process, terminate } = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const process = launch();
        const stopping = fromPromise(() => process.terminate(1_000));
        const confirmed = confirmationTimeout === undefined ? stopping : Effect.raceFirst(
          stopping,
          sleepUnref(confirmationTimeout).pipe(Effect.andThen(Effect.fail(new Error("The utility host exit was not confirmed.")))),
        );
        const terminate = confirmed.pipe(
          Effect.orDie,
          Effect.asVoid,
          Effect.tap(() => Effect.sync(() => onGone(process.pid))),
        );
        return { process, terminate };
      }),
      (resource) => resource.terminate,
    ).pipe(Scope.provide(scope));
    const connection = new HostConnection(process, scope, terminate);
    yield* Scope.addFinalizer(scope, Effect.sync(() => {
      connection.open = false;
      connection.failPending(new Error("The plugin host exited."));
    }));
    return connection;
  });

  readonly request = Effect.fnUntraced(function* (
    this: HostConnection, id: number, plugin: string | null, method: string, timeout: number, send: () => void,
  ) {
    if (!this.open) return yield* Effect.fail(new Error("The plugin host is not running."));
    const reply = Deferred.makeUnsafe<unknown, Error>();
    this.pending.set(id, { reply, plugin, method });
    return yield* Effect.try({
      try: send,
      catch: () => new Error("The plugin host request could not be sent."),
    }).pipe(
      Effect.andThen(Effect.raceFirst(
        Deferred.await(reply),
        sleepUnref(timeout).pipe(Effect.andThen(Effect.fail(new Error(`The plugin host did not answer within ${timeout / 1000} s.`)))),
      )),
      Effect.ensuring(Effect.sync(() => { this.pending.delete(id); })),
    );
  });

  finish(id: number, outcome: Error | { value: unknown }) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    Deferred.doneUnsafe(pending.reply, outcome instanceof Error ? Effect.fail(outcome) : Effect.succeed(outcome.value));
  }

  failPending(error: Error, preserveMethod?: string): void {
    for (const [id, { method }] of this.pending) if (method !== preserveMethod) this.finish(id, error);
  }

  blamedPlugins(): Set<string> {
    const plugins = new Set<string>();
    for (const { plugin } of this.pending.values()) if (plugin) plugins.add(plugin);
    return plugins;
  }

  dispose() {
    // A later stop can retry termination if cleanup could not confirm the process was gone.
    // The scope and its requests already closed on the first attempt.
    return this.open ? Scope.close(this.scope, Exit.void) : this.terminate;
  }
}
