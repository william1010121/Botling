// Core schemas and implementations for the live API descriptors (core/live-sources/service.ts does the work).
import { z } from "zod";
import { LIVE_SOURCE_MAX, LIVE_VIEW_SOURCES, LIVE_VIEW_TAILS } from "../../../contract/live-source";
import { TAIL_JSON_BYTES } from "../../live-sources/progress";
import type { LIVE_API } from "../../../contract/plugin-api/live";
import { str } from "../snapshot";
import { handle, type Handlers } from "./types";

/** A view's own id (it makes one per shown view, e.g. a random UUID): a lease key, never a path. */
const ViewId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const WatchParams = z.object({
  plugin: str(214), bot: str(64), view: ViewId,
  sources: z.array(z.string().min(1).max(LIVE_SOURCE_MAX)).max(LIVE_VIEW_SOURCES),
  /** Of `sources`, the ones whose whole tail the answer carries (a custom progress card draws from it). */
  tails: z.array(z.string().min(1).max(LIVE_SOURCE_MAX)).max(LIVE_VIEW_TAILS).optional(),
});
const UnwatchParams = z.object({ plugin: str(214), view: ViewId });

const LiveProgress = z.object({
  kind: z.enum(["steps", "percent", "tqdm", "json", "tail"]),
  current: z.number().nullable(), total: z.number().nullable(), percent: z.number().nullable(),
  detail: z.string().nullable(), lines: z.array(z.string()),
});
const LiveReading = z.object({
  source: z.string(),
  status: z.enum(["approve", "waiting", "ok", "error"]),
  progress: LiveProgress.nullable(),
  error: z.string().nullable(),
  readAt: z.number().nullable(),
  approval: z.object({ host: z.string(), command: z.string(), folder: z.string() }).nullable(),
  tail: z.string().max(TAIL_JSON_BYTES).nullable().optional(),
});

const unavailable = () => new Error("Live sources are not available here.");

export const liveHandlers = {
  "live.watch": handle(WatchParams, z.array(LiveReading), (world, data, { plugin }) => {
    if (!world.live) throw unavailable();
    return world.live.watch(plugin.manifest.name, data.view, data.bot, data.sources, data.tails ?? []);
  }),
  "live.unwatch": handle(UnwatchParams, z.null(), (world, data, { plugin }) => {
    if (!world.live) throw unavailable();
    world.live.unwatch(plugin.manifest.name, data.view);
    return null;
  }),
} satisfies Handlers<typeof LIVE_API>;
