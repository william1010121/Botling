import { z } from "zod";
import type { PilotInput, PilotSurfaceInput, PilotResult, PilotTarget } from "../../contract/pilot";
import {
  duelData, duelReceipt, duelSurface, eventCenter, researchSurface, routine, routineList, surfaceCatalog,
  surfaceDecision, surfaceRoute, surfaceThread, surfaceView, threadReceipt, workstreamData, type SurfaceRoute,
} from "../../contract/pilot-surfaces";

type Decoder = (value: unknown) => PilotResult;
const badResponse = { ok: false, status: 502 } as const;

function decode<T>(schema: z.ZodType<T>, matches: (value: T) => boolean = () => true): Decoder {
  return (value) => {
    const parsed = schema.safeParse(value);
    return parsed.success && matches(parsed.data) ? { ok: true, value: parsed.data } : badResponse;
  };
}

export function surfaceRequest(input: PilotInput): {
  path: string; data?: object; decode: Decoder; needsSurface?: true;
} | undefined {
  switch (input.type) {
    case "surfaceGrant": case "surfaceCatalog": case "surfaceOpen": case "surfaceView": case "surfaceThread": case "surfaceSend":
    case "duelCreate": case "duelConfirm": case "eventCenter": case "eventResolve":
      return { ...surfaceOperation(input), needsSurface: true };
    case "routines":
      return { path: query(`/api/bots/${input.id}/routines`, { before: input.before }), decode: decode(routineList) };
    case "routineControl":
      return { path: `/api/bots/${input.id}/routines/control`, data: { id: input.routineId, operation: input.operation },
        decode: decode(routine, (row) => row.id === input.routineId) };
  }
}

function query(path: string, values: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined) params.set(key, String(value));
  return params.size ? `${path}?${params}` : path;
}

function surfaceOperation(input: Exclude<PilotSurfaceInput, { type: "routineControl" | "routines" }>) {
  const { id } = input;
  const root = `/api/bots/${id}`;
  const base = root + "/surfaces";
  const center = root + "/event-center";
  const sameRoute = (target: PilotTarget, route: SurfaceRoute) =>
    route.projectId === id && route.surfaceId === target.surfaceId && route.entityId === target.entityId;
  switch (input.type) {
    case "surfaceGrant": {
      const { type: _type, id: _id, ...data } = input;
      return { path: root + "/plugin-grants", data, decode: decode(z.null()) };
    }
    case "surfaceCatalog":
      return { path: base, decode: decode(surfaceCatalog, (rows) =>
        new Set(rows.map((row) => row.surfaceId)).size === rows.length &&
        rows.every(({ surfaceId, view }) => !view || (view.kind === "chat" ? surfaceId === "chat" : view.pluginId === surfaceId))) };
    case "surfaceOpen":
      return { path: base + "/open", data: { target: input.target },
        decode: decode(surfaceRoute, (route) => sameRoute(input.target, route)) };
    case "surfaceView": {
      const { target, before } = input;
      return { path: query(`${base}/${target.surfaceId}/view`, { entity: target.entityId, before }),
        decode: decode(surfaceView, ({ route, state }) => sameRoute(target, route) && state.every((row) =>
          row.projectId === id && row.surfaceId === target.surfaceId && (!target.entityId || row.id === target.entityId) &&
          (target.surfaceId !== researchSurface || workstreamData.safeParse(row.data).success) &&
          (target.surfaceId !== duelSurface || duelData.safeParse(row.data).success))) };
    }
    case "surfaceThread": {
      const { target, before } = input;
      return { path: query(`${base}/${target.surfaceId}/thread`, { entity: target.entityId, before }),
        decode: decode(surfaceThread, ({ route, messages }) => sameRoute(target, route) &&
          messages.every((row) => (!target.entityId || row.entityId === target.entityId) &&
            (before === undefined || row.sequence < before))) };
    }
    case "surfaceSend":
      return { path: `${base}/${input.target.surfaceId}/thread`,
        data: { requestId: input.requestId, text: input.text, entityId: input.target.entityId },
        decode: decode(threadReceipt) };
    case "duelCreate":
      return { path: base + "/emit", data: {
        kind: "create", requestId: input.requestId, target: { surfaceId: duelSurface },
        input: { title: input.title, brief: input.brief },
        refs: input.chatMessageId ? [{ surfaceId: "chat", entityId: String(input.chatMessageId) }] : [],
      }, decode: decode(duelReceipt, (receipt) => receipt.requestId === input.requestId &&
        receipt.target.surfaceId === duelSurface && receipt.status === "created") };
    case "duelConfirm":
      return { path: base + "/emit", data: { kind: "confirm", requestId: input.requestId,
        target: input.target, expectedVersion: input.expectedVersion },
        decode: decode(duelReceipt, (receipt) => receipt.requestId === input.requestId &&
          receipt.target.surfaceId === input.target.surfaceId && receipt.target.entityId === input.target.entityId &&
          receipt.status === "queued") };
    case "eventCenter":
      return { path: query(center, { before: input.before }), decode: decode(eventCenter, (page) =>
        page.projectId === id && page.entries.every((row) => row.projectId === id) &&
        page.pending.every((row) => row.projectId === id)) };
    case "eventResolve":
      return { path: `${center}/decisions/${input.decisionId}/resolve`,
        data: { requestId: input.requestId, optionId: input.optionId, expectedVersion: input.expectedVersion },
        decode: decode(surfaceDecision, (row) => row.id === input.decisionId && row.projectId === id &&
          row.version === input.expectedVersion + 1 && (row.status === "approved" || row.status === "rejected")) };
  }
}
