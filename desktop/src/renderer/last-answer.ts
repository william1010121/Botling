// The last answer of a read, kept in memory per client: a view that opens again draws it at once and asks again behind it.
// Kept content is for looking only until `fresh` (this view has its own answer); a change drops it, and a read sent before
// a change never takes that change's place. Not a cache framework: no expiry, no sharing of requests.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Client } from "./client";

interface Kept { value: unknown; changes: number }
const clients = new WeakMap<Client, Map<string, Kept>>();

function slot(client: Client, key: string): Kept {
  const slots = clients.get(client) ?? new Map<string, Kept>();
  clients.set(client, slots);
  const found = slots.get(key) ?? { value: undefined, changes: 0 };
  slots.set(key, found);
  return found;
}

export interface LastAnswer<T> {
  view: T | null;
  /** This view was answered since it opened: what it shows may be acted on. */
  fresh: boolean;
  /** A read has answered or failed (or there is something to show). */
  settled: boolean;
  /** Asks again; the content stays meanwhile, and on a failure. */
  refresh: () => Promise<void>;
  /** A change's answer (or a newer pushed view). False: it is not this view's shape, and nothing changed. */
  take: (value: unknown) => boolean;
  /** A change is about to be sent: what was kept is no longer true, and reads already sent are too old. */
  drop: () => void;
}

export function useLastAnswer<T>(client: Client, key: string, ask: () => unknown, accept: (value: unknown) => value is T,
  options: { enabled?: boolean; again?: unknown; onError?: (failure: unknown, shown: boolean) => void } = {}): LastAnswer<T> {
  const { enabled = true, again } = options;
  const [state, setState] = useState<{ key: string; view: T | null; fresh: boolean; failed: boolean } | null>(null);
  const latest = useRef({ key, ask, accept, onError: options.onError });
  latest.current = { key, ask, accept, onError: options.onError };
  const own = state?.key === key ? state : null;
  const stored = slot(client, key).value;
  const view = own?.view ?? (stored === undefined ? null : stored as T);

  const take = useCallback((value: unknown): boolean => {
    if (!latest.current.accept(value)) return false;
    const kept = slot(client, key);
    kept.changes += 1;
    kept.value = value;
    if (latest.current.key === key) setState({ key, view: value, fresh: true, failed: false });
    return true;
  }, [client, key]);
  const drop = useCallback(() => {
    const kept = slot(client, key);
    const shown = kept.value === undefined ? null : kept.value as T;
    kept.changes += 1;
    kept.value = undefined;
    // What is on screen stays there while the change is on its way.
    setState((now) => now?.key === key && now.view !== null ? now : { key, view: shown, fresh: false, failed: false });
  }, [client, key]);
  const refresh = useCallback((): Promise<void> => {
    const kept = slot(client, key);
    const sent = kept.changes;
    const old = () => kept.changes !== sent || latest.current.key !== key;
    const fail = (failure: unknown) => {
      if (old()) return;
      const shown = kept.value !== undefined;
      setState((now) => ({ key, view: now?.key === key ? now.view : shown ? kept.value as T : null, fresh: now?.key === key && now.fresh, failed: true }));
      latest.current.onError?.(failure, shown);
    };
    let answer: unknown;
    try { answer = latest.current.ask(); } catch (failure) { answer = Promise.reject(failure); }
    return Promise.resolve(answer).then((value) => {
      if (old()) return;
      if (!latest.current.accept(value)) return fail(null);
      kept.value = value;
      setState({ key, view: value, fresh: true, failed: false });
    }, fail);
  }, [client, key]);
  useEffect(() => { if (enabled) void refresh(); }, [refresh, enabled, again]);
  return { view, fresh: !!own?.fresh, settled: view !== null || !!own?.failed, refresh, take, drop };
}
