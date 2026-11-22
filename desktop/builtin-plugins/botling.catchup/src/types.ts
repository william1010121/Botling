import type { DecorationView } from "../../../../Web/src/types";

/** A summary as the chat page draws it: a decoration's data (catchup.ts `CatchUpDecoration`). */
export interface CatchUpView {
  /** The range and language summarized. */
  key: string;
  kind?: "unread" | "interval";
  manual?: boolean;
  automatic?: boolean;
  speakerCounts?: Record<string, number> | null;
  requestedBy?: string | null;
  /** Grows with each run of the summary (a retry is a newer one): the page tells a failure it retried from the new one. */
  attempt?: number;
  /** A ready summary whose board grew after it was made (catchup.ts `grown`): the board's switch gets a second button that asks again. */
  stale?: boolean;
  /** The whole board is being summarized again, or that failed, while this summary is still the one shown. `attempt` is that run's. */
  refresh?: { state: "loading" | "failed"; attempt: number };
  ids: string[];
  count: number;
  heads?: number | null;
  state: "loading" | "ready" | "failed";
  bullets: string[];
  error?: string | null;
  model: string;
  since?: string | null;
  until?: string | null;
  latest?: string | null;
  /** When each covered message that holds cards was posted (epoch ms by message id), for the card shelf. */
  postedAt?: Record<string, number>;
}

/** The summary a decoration of this plugin carries. */
export function viewOf(decoration: DecorationView): CatchUpView {
  const data = (decoration.data ?? {}) as CatchUpView;
  return { ...data, ids: data.ids ?? decoration.fold ?? [] };
}
