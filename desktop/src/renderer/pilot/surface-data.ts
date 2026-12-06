import { useEffect, useState } from "react";
import type { z } from "zod";
import type { PilotInput } from "../../contract/pilot";
import { surfaceRoute, type EventCenterSnapshot, type SurfaceCatalog, type SurfaceRoute } from "../../contract/pilot-surfaces";
import { usePilotActions } from "./actions";

export type SurfaceConnection = { online: boolean; revision: number };
export const chatSurface = "chat";
export const eventSurface = "event-center";
export const routinesSurface = "routines";

export function grantedPluginSurfaces(catalog: SurfaceCatalog) {
  return catalog.filter(({ granted, surfaceId }) => granted === true &&
    surfaceId !== chatSurface && surfaceId !== eventSurface && surfaceId !== routinesSurface);
}

export function routeHash(route: SurfaceRoute) {
  const params = new URLSearchParams({ project: route.projectId, surface: route.surfaceId });
  if (route.entityId) params.set("entity", route.entityId);
  return "#" + params.toString();
}

export function readRoute(hash: string) {
  const params = new URLSearchParams(hash.slice(1));
  const result = surfaceRoute.safeParse({
    projectId: params.get("project"), surfaceId: params.get("surface"), entityId: params.get("entity") ?? undefined,
  });
  return result.success ? result.data : undefined;
}

export function useSurfacePages<T, C>(
  schema: z.ZodType<T>, request: (before?: C) => PilotInput, cursor: (page: T) => C | null,
  { online, revision }: SurfaceConnection,
) {
  const { post } = usePilotActions();
  const [depth, setDepth] = useState(1);
  const [retry, setRetry] = useState(0);
  const [pages, setPages] = useState<T[]>([]);
  const [error, setError] = useState<number>();
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!online) { setLoading(false); return; }
    let active = true;
    async function read() {
      setLoading(true);
      const next: T[] = [];
      let before: C | undefined;
      for (let index = 0; index < depth; index += 1) {
        const result = await post(request(before));
        if (!active) return;
        const parsed = result.ok ? schema.safeParse(result.value) : undefined;
        if (!parsed?.success) {
          const status = result.ok ? 502 : result.status;
          if (status === 403 || status === 404) setPages([]);
          setError(status);
          setLoading(false);
          return;
        }
        next.push(parsed.data);
        const previous = cursor(parsed.data);
        if (previous === null || before === previous) break;
        before = previous;
      }
      setPages(next);
      setError(undefined);
      setLoading(false);
    }
    void read();
    return () => { active = false; };
  }, [post, schema, request, cursor, online, revision, depth, retry]);

  return {
    pages, error, loading, retry: () => setRetry((value) => value + 1),
    more: pages.length > 0 && cursor(pages[pages.length - 1]) !== null
      ? () => setDepth((value) => value + 1) : undefined,
  };
}

export const pageCursor = <C>(page: { nextBefore: C | null }) => page.nextBefore;
export const noCursor = () => null;

export function eventBadge(snapshot: EventCenterSnapshot | undefined, seen: ReadonlySet<string>, approvalCount = 0) {
  return eventBreakdown(snapshot, seen, approvalCount).reduce((sum, count) => sum + count, 0);
}

/** Unseen P0 and P2 entries plus pending decisions (shown as P1), so the badge can tell which level is waiting. */
export function eventBreakdown(snapshot: EventCenterSnapshot | undefined, seen: ReadonlySet<string>, approvalCount = 0) {
  const counts: [number, number, number] = [0, (snapshot?.pending.length ?? 0) + approvalCount, 0];
  if (!snapshot) return counts;
  const unseen = new Map(snapshot.entries.filter((entry) => entry.priority !== 1 && !seen.has(entry.deliveryId))
    .map((entry) => [entry.deliveryId, entry.priority]));
  for (const priority of unseen.values()) counts[priority]++;
  return counts;
}
