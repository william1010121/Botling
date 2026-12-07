import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { z } from "zod";
import {
  pilotInput, pilotBots, pilotEngineModels, pilotLiveFrame, pilotPlugins, pilotProject, pilotProjectCwd, pilotRoutineRow, pilotRoutineRows, pilotRoutineRuns,
  pilotSnapshot, pilotUpload,
  type PilotInput, type PilotEvent, type PilotLiveFrame, type PilotProject, type PilotResult,
} from "../../contract/pilot";

import { privateDirectory } from "./paths";
import { NOTE_ASSET_NAME, NOTE_BOT_ID, NOTE_FRAME_BYTES, noteEvent, type NoteRequest } from "../../contract/pilot-note";
import { surfaceRequest } from "./surfaces";

const timeout = 10_000;
const bodyLimit = 64 * 1024;
const responseLimit = 8 * 1024 * 1024;
const eventLimit = 64 * 1024;
/** A live frame carries a turn's text since the frame before and its changed steps: it can be larger than a notice. */
const liveEventLimit = 1024 * 1024;
const uploadLimit = 16 * 1024 * 1024;

const capabilities = z.object({
  desktopProtocol: z.literal(1), sshUnix: z.boolean().optional(), surfaceDesktop: z.boolean().optional(), liveSteps: z.boolean().optional(),
});
const executionFolder = z.strictObject({ folder: pilotProjectCwd });
const sentMessage = z.object({ id: z.int().positive() });
const metaVersion = z.object({ version: z.int().nonnegative() });

/** Options of a socket: `onLive` asks Core v5 for its live turn frames (`/api/events?live=1`, local socket only). */
export interface PilotSocketOptions { onLive?: (frame: PilotLiveFrame) => void }

/** These reach Core v5 only over the local socket, never through an SSH forward. */
const LOCAL_ONLY: ReadonlySet<PilotInput["type"]> = new Set([
  "executionFolder", "messageMeta", "workerCancel", "workerMessage", "subBotCreate", "subBotClose", "subBotReplyClaim",
  "routineList", "routineCreate", "routineHistory",
]);
const reload = z.object({ rejected: z.array(z.string()) });
const changed = z.object({ projectIds: z.array(z.string()).max(128) });

function route(input: PilotInput): [path: string, data?: object, method?: "PATCH"] | undefined {
  switch (input.type) {
    case "cancel": return [`/api/bots/${input.id}/turns/cancel`, { messageId: input.messageId }];
    case "frameCall": {
      const { type: _type, ...call } = input;
      return ["/api/plugins/frame-call", call];
    }
    case "framePin": return [`/api/bots/${input.id}/frame-records`, {
      pluginId: input.pluginId, revision: input.revision, slot: "pinItems", contribution: input.contribution,
      id: input.frameId, fallback: input.text, data: { text: input.text },
    }];
    case "framePinCard": return [`/api/bots/${input.id}/frame-records`, {
      pluginId: input.pluginId, revision: input.revision, slot: "pinItems", contribution: input.contribution,
      id: input.frameId, fallback: input.fallback, data: input.data,
    }];
    case "frameUnpin": return [`/api/bots/${input.id}/frame-records/remove`, { id: input.frameId }];
    case "bots": return ["/api/bots"];
    case "plugins": return ["/api/plugins"];
    case "reloadPlugins": return ["/api/plugins/reload", {}];
    case "executionFolder": return [`/api/bots/${input.id}/execution-folder`];
    case "snapshot": return [`/api/bots/${input.id}/snapshot${input.before ? `?before=${input.before}` : ""}`];
    case "create": return ["/api/bots", { id: input.id, name: input.name }];
    case "workerDefaults": return [`/api/bots/${input.id}`, input.patch, "PATCH"];
    case "projectSettings": {
      const { type: _type, id, ...patch } = input;
      return [`/api/bots/${id}`, patch, "PATCH"];
    }
    case "engineModels": return [`/api/engines/${input.engine}/models`];
    case "send": case "dispatch": {
      const { id, type, ...payload } = input;
      return [`/api/bots/${id}/${type === "send" ? "messages" : "workers"}`, payload];
    }
    case "decide": return [`/api/approvals/${input.id}`, input.decision];
    case "messageMeta": return [`/api/bots/${input.id}/messages/${input.messageId}/meta`, input.meta];
    case "subBotCreate": {
      const { type: _type, id, childId, ...payload } = input;
      return [`/api/bots/${id}/sub-bots`, { id: childId, ...payload }];
    }
    case "subBotReplyClaim": return [`/api/bots/${input.id}/sub-bot-replies/claim`, { messageId: input.messageId }];
    case "subBotClose": return [`/api/bots/${input.id}/sub-bots/close`, {}];
    case "workerMessage": return [`/api/bots/${input.id}/workers/${input.workerId}/messages`, { text: input.text }];
    case "workerCancel": return [`/api/bots/${input.id}/workers/${input.workerId}/cancel`, {}];
    case "routineList": return [`/api/bots/${input.id}/routines${input.before ? `?before=${input.before}` : ""}`];
    case "routineCreate": {
      const { requestId, ...schedule } = input.schedule;
      return [`/api/bots/${input.id}/routines`, { ...schedule, request_id: requestId }];
    }
    case "routineHistory": return [`/api/bots/${input.id}/routines/${input.routineId}/history`];
  }
}

// A project folder is a path on the core's own machine, so only the local core's folder reaches the pilot.
function localProject(project: PilotProject, local: boolean): PilotProject {
  if (local) return project;
  const { cwd: _cwd, ...rest } = project;
  return rest;
}

function readResult(input: PilotInput, result: PilotResult, local: boolean): PilotResult {
  if (!result.ok || input.type === "frameCall") return result;
  if (input.type === "snapshot") {
    const parsed = pilotSnapshot.safeParse(result.value);
    if (!parsed.success || parsed.data.project.id !== input.id) return { ok: false, status: 502 };
    return { ok: true, value: { ...parsed.data, project: localProject(parsed.data.project, local) } };
  }
  if (input.type === "projectSettings") {
    const parsed = pilotProject.safeParse(result.value);
    if (!parsed.success || parsed.data.id !== input.id) return { ok: false, status: 502 };
    return { ok: true, value: localProject(parsed.data, local) };
  }
  if (input.type === "bots") {
    const parsed = pilotBots.safeParse(result.value);
    return parsed.success ? { ok: true, value: parsed.data.map((bot) => localProject(bot, local)) } : { ok: false, status: 502 };
  }
  if (input.type === "send") {
    // The stored row's id (a plugin's slash command answers with something else: then nothing).
    const parsed = sentMessage.safeParse(result.value);
    return { ok: true, value: parsed.success ? { id: parsed.data.id } : null };
  }
  if (input.type === "routineCreate") {
    const parsed = pilotRoutineRow.safeParse(result.value);
    return parsed.success && parsed.data.task === input.schedule.task.trim() ? { ok: true, value: parsed.data } : { ok: false, status: 502 };
  }
  if (input.type === "subBotCreate" || input.type === "subBotClose" || input.type === "subBotReplyClaim") return result;
  const schema = input.type === "executionFolder" ? executionFolder
    : input.type === "plugins" ? pilotPlugins
    : input.type === "reloadPlugins" ? reload : input.type === "engineModels" ? pilotEngineModels
      : input.type === "messageMeta" ? metaVersion : input.type === "routineHistory" ? pilotRoutineRuns
        : input.type === "routineList" ? pilotRoutineRows : undefined;
  if (!schema) return { ok: true, value: null };
  const parsed = schema.safeParse(result.value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, status: 502 };
}

export class PilotSocket {
  readonly #lifetime = new AbortController();
  #ready = false;
  #surfaceDesktop = false;
  #stream?: ClientRequest;
  #retry?: ReturnType<typeof setTimeout>;
  #subscription = new AbortController();
  #emit?: (event: PilotEvent) => void;
  #finishReconnect?: (ready: boolean) => void;

  constructor(private readonly socketPath: string, private readonly retryMs = 500,
    private readonly forwarded?: { available(): boolean }, private readonly options: PilotSocketOptions = {}) {}

  #isSocket(): boolean {
    try {
      if (this.forwarded && !this.forwarded.available()) return false;
      const dir = dirname(this.socketPath);
      if (privateDirectory(dir) !== dir) return false;
      const socket = lstatSync(this.socketPath);
      return socket.isSocket() && socket.uid === process.getuid?.() &&
        (!this.forwarded || (socket.mode & 0o777) === 0o600);
    } catch {
      return false;
    }
  }

  async post(value: unknown): Promise<PilotResult> {
    const input = (() => {
      try { return pilotInput.safeParse(value); }
      catch { return undefined; }
    })();
    if (!input?.success) return { ok: false, status: 400 };
    if (!this.#ready) return { ok: false, status: 503 };
    const surface = surfaceRequest(input.data);
    if (surface) {
      if (this.forwarded) return { ok: false, status: 403 };
      if (surface.needsSurface && !this.#surfaceDesktop) return { ok: false, status: 404 };
      const result = await this.#json(surface.path, surface.data);
      return result.ok ? surface.decode(result.value) : result;
    }
    if (this.forwarded && input.data.type === "projectSettings" && input.data.cwd !== undefined) {
      return { ok: false, status: 403 };
    }
    if (this.forwarded && LOCAL_ONLY.has(input.data.type)) return { ok: false, status: 403 };
    const endpoint = route(input.data);
    if (!endpoint) return { ok: false, status: 400 };
    const [path, data, method] = endpoint;
    const result = await this.#json(path, data, input.data.type === "engineModels" ? 40_000 : timeout, method);
    if (input.data.type === "create" && !result.ok && result.status === 409 && this.#ready) {
      const existing = await this.#json(`/api/bots/${input.data.id}/snapshot`);
      const snapshot = existing.ok ? pilotSnapshot.safeParse(existing.value) : undefined;
      if (snapshot?.success && snapshot.data.project.id === input.data.id && snapshot.data.project.name === input.data.name) {
        return { ok: true, value: null };
      }
    }
    return readResult(input.data, result, !this.forwarded);
  }

  #readyEvent(): PilotEvent {
    return this.#surfaceDesktop ? { type: "ready", surfaces: true } : { type: "ready" };
  }

  subscribe(emit: (event: PilotEvent) => void): void {
    if (this.#ready) { emit(this.#readyEvent()); return; }
    this.#emit = emit;
    if (this.#stream || this.#retry || this.#lifetime.signal.aborted) return;
    const signal = this.#subscription.signal;
    // Reserve the connection slot while the protocol probe is in flight.
    const reconnect = () => {
      if (signal.aborted) return;
      this.#ready = false;
      this.#surfaceDesktop = false;
      this.#stream = undefined;
      if (this.#lifetime.signal.aborted) return;
      this.#retry = setTimeout(connect, this.retryMs);
      emit({ type: "offline" });
    };
    const connect = async () => {
      const result = await this.#json("/api/capabilities");
      if (signal.aborted) return;
      this.#retry = undefined;
      const protocol = result.ok && capabilities.safeParse(result.value);
      if (!protocol || !protocol.success || (this.forwarded && protocol.data.sshUnix !== true) ||
          !this.#isSocket()) return reconnect();
      this.#surfaceDesktop = !this.forwarded && protocol.data.surfaceDesktop === true;
      const onLive = !this.forwarded && protocol.data.liveSteps === true ? this.options.onLive : undefined;
      const query = new URLSearchParams();
      if (this.#surfaceDesktop) query.set("surfaces", "1");
      if (onLive) query.set("live", "1");
      const stream = this.#stream = request({
        socketPath: this.socketPath, path: query.size ? `/api/events?${query}` : "/api/events",
        signal,
        agent: false, headers: { Host: "localhost", Accept: "text/event-stream" },
      }, (res) => {
        if (res.statusCode !== 200 || res.headers["content-type"]?.split(";")[0] !== "text/event-stream") {
          stream.destroy();
          return;
        }
        stream.setTimeout(35_000, () => stream.destroy());
        readEvents(res, (event) => {
          if (signal.aborted) return;
          if (event.type === "ready") this.#ready = true;
          if (this.#ready) emit(event.type === "ready" ? this.#readyEvent() : event);
          if (event.type === "ready") this.#finishReconnect?.(true);
        }, onLive && ((frame) => { if (!signal.aborted && this.#ready) onLive(frame); }));
      });
      stream.setTimeout(timeout, () => stream.destroy());
      stream.on("error", () => {});
      stream.once("close", reconnect);
      stream.end();
    };
    this.#retry = setTimeout(connect, 0);
  }

  async reconnect(): Promise<boolean> {
    const emit = this.#emit;
    if (!emit || this.#lifetime.signal.aborted) return false;
    this.#stopSubscription();
    this.#subscription = new AbortController();
    emit({ type: "offline" });
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#finishReconnect?.(false), timeout);
      this.#finishReconnect = (ready) => {
        clearTimeout(timer);
        this.#finishReconnect = undefined;
        resolve(ready);
      };
      this.subscribe(emit);
    });
  }

  #stopSubscription() {
    this.#subscription.abort();
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#stream = undefined;
    this.#ready = false;
    this.#surfaceDesktop = false;
    this.#finishReconnect?.(false);
  }

  close(): void {
    this.#lifetime.abort();
    this.#stopSubscription();
  }

  async #json(path: string, data?: object, deadline = timeout, method?: "PATCH"): Promise<PilotResult> {
    const result = await this.#read(path, "application/json", responseLimit, data, deadline, method);
    if (!result.ok) return result;
    try { return { ok: true, value: JSON.parse(result.bytes.toString("utf8")) }; }
    catch { return { ok: false, status: 502 }; }
  }

  async note({ id, method, input }: NoteRequest): Promise<PilotResult> {
    if (!this.#ready || this.forwarded || !NOTE_BOT_ID.test(id)) return { ok: false, status: 403 };
    const bytes = Buffer.from(JSON.stringify({ method, input }));
    if (bytes.length > NOTE_FRAME_BYTES) return { ok: false, status: 413 };
    const body = { bytes, type: "application/json" };
    const result = await this.#read(`/api/bots/${id}/note`, "application/json", NOTE_FRAME_BYTES, undefined, timeout, undefined, body);
    if (!result.ok) return result;
    try {
      const parsed = z.strictObject({ result: z.json() }).safeParse(JSON.parse(result.bytes.toString("utf8")));
      return parsed.success ? { ok: true, value: parsed.data.result } : { ok: false, status: 502 };
    } catch { return { ok: false, status: 502 }; }
  }

  async noteAsset(id: string, name: string) {
    if (!this.#ready || this.forwarded || !NOTE_BOT_ID.test(id) || !NOTE_ASSET_NAME.test(name)) {
      return { ok: false, status: 403 } as const;
    }
    return this.#read(`/api/bots/${id}/note-assets/${name}`, "application/octet-stream", 20 * 1024 * 1024);
  }

  async asset(path: string, mime: string) {
    if (!this.#ready) return { ok: false, status: 503 } as const;
    return this.#read(path, mime, 4 * 1024 * 1024);
  }

  async html(path: string) {
    if (!this.#ready) return { ok: false, status: 503 } as const;
    return this.#read(path, "application/octet-stream", 256 * 1024);
  }

  /**
   * Uploads one file for a later message (POST /api/bots/:id/attachments, multipart). Core v5 checks the type and size
   * again; the name here is already one clean line (no slash, backslash, quote or control character).
   */
  async upload(projectId: string, file: { name: string; mimeType: string; bytes: Buffer }): Promise<PilotResult> {
    if (!this.#ready) return { ok: false, status: 503 };
    if (this.forwarded) return { ok: false, status: 403 };
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) return { ok: false, status: 400 };
    if (!file.bytes.length || file.bytes.length > uploadLimit) return { ok: false, status: 413 };
    // eslint-disable-next-line no-control-regex
    if (!/^[^/\\"\u0000-\u001f\u007f]{1,255}$/u.test(file.name) || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(file.mimeType)) {
      return { ok: false, status: 400 };
    }
    const boundary = `----botling${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n`
      + `Content-Type: ${file.mimeType}\r\n\r\n`);
    const body = Buffer.concat([head, file.bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const result = await this.#read(`/api/bots/${projectId}/attachments`, "application/json", responseLimit, undefined, 60_000, undefined,
      { bytes: body, type: `multipart/form-data; boundary=${boundary}` });
    if (!result.ok) return result;
    try {
      const parsed = pilotUpload.safeParse(JSON.parse(result.bytes.toString("utf8")));
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, status: 502 };
    } catch { return { ok: false, status: 502 }; }
  }

  async attachment(projectId: string, messageId: string, id: string) {
    if (!this.#ready) return { ok: false, status: 503 } as const;
    return this.#read(`/api/bots/${projectId}/attachments/${messageId}/${id}`, "application/octet-stream", 16 * 1024 * 1024);
  }

  #read(path: string, type: string, limit: number, data?: object, deadline = timeout, method?: "PATCH",
    raw?: { bytes: Buffer; type: string }):
    Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }> {
    if (!this.#isSocket()) return Promise.resolve({ ok: false, status: 503 });
    const body = raw ? raw.bytes : data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    if (body && !raw && body.length > bodyLimit) return Promise.resolve({ ok: false, status: 413 });
    const contentType = raw ? raw.type : "application/json";
    return new Promise((resolve) => {
      const fail = () => resolve({ ok: false, status: 503 });
      const req = request({
        socketPath: this.socketPath, path, method: method ?? (body ? "POST" : "GET"), agent: false,
        signal: AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(deadline)]),
        headers: { Host: "localhost", Accept: type,
          ...(body && { "Content-Type": contentType, "Content-Length": body.length }) },
      }, (res) => {
        res.on("error", fail);
        res.once("aborted", fail);
        const status = res.statusCode ?? 502;
        if (status < 200 || status >= 300 || res.headers["content-type"]?.split(";")[0] !== type) {
          resolve({ ok: false, status: status >= 400 && status < 600 ? status : 502 });
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length <= limit) chunks.push(chunk);
          else {
            resolve({ ok: false, status: 502 });
            res.destroy();
          }
        });
        res.on("end", () => resolve({ ok: true, bytes: Buffer.concat(chunks) }));
      });
      req.on("error", fail);
      req.end(body);
    });
  }
}

function readEvents(res: IncomingMessage, emit: (event: PilotEvent) => void, onLive?: (frame: PilotLiveFrame) => void) {
  res.setEncoding("utf8");
  const limit = onLive ? liveEventLimit : eventLimit;
  let pending = "";
  res.on("error", () => {});
  res.on("data", (chunk: string) => {
    pending += chunk;
    while (true) {
      const boundary = /\r?\n\r?\n/.exec(pending);
      if (!boundary) break;
      if (boundary.index > limit) { res.destroy(); return; }
      const frame = pending.slice(0, boundary.index);
      pending = pending.slice(boundary.index + boundary[0].length);
      const event = /^event: ?(\w+)$/m.exec(frame)?.[1];
      if (event === "ready" || event === "refresh" || event === "plugins") emit({ type: event });
      if (event === "note" && onLive) {
        try {
          const note = noteEvent.safeParse(JSON.parse(/^data: ?(.*)$/m.exec(frame)?.[1] ?? ""));
          if (note.success) emit({ type: "note", note: note.data });
        } catch { continue; }
      }
      if (event === "live" && onLive) {
        try {
          const live = pilotLiveFrame.safeParse(JSON.parse(/^data: ?(.*)$/m.exec(frame)?.[1] ?? ""));
          if (live.success) onLive(live.data);
        } catch { continue; }
      }
      if (event === "changed") {
        try {
          const payload = changed.safeParse(JSON.parse(/^data: ?(.*)$/m.exec(frame)?.[1] ?? ""));
          if (payload.success) emit({ type: event, projectIds: payload.data.projectIds });
        } catch { continue; }
      }
    }
    if (pending.length > limit) res.destroy();
  });
}
