import { lstatSync } from "node:fs";
import { dirname } from "node:path";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { z } from "zod";
import {
  pilotInput, pilotBots, pilotEngineModels, pilotPlugins, pilotProject, pilotSnapshot,
  type PilotInput, type PilotEvent, type PilotProject, type PilotResult,
} from "../../contract/pilot";

import { privateDirectory } from "./paths";
import { surfaceRequest } from "./surfaces";

const timeout = 10_000;
const bodyLimit = 64 * 1024;
const responseLimit = 8 * 1024 * 1024;
const eventLimit = 64 * 1024;

const capabilities = z.object({ desktopProtocol: z.literal(1), sshUnix: z.boolean().optional(), surfaceDesktop: z.boolean().optional() });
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
  const schema = input.type === "plugins" ? pilotPlugins
    : input.type === "reloadPlugins" ? reload : input.type === "engineModels" ? pilotEngineModels : undefined;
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
    private readonly forwarded?: { available(): boolean }) {}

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
      const stream = this.#stream = request({
        socketPath: this.socketPath, path: this.#surfaceDesktop ? "/api/events?surfaces=1" : "/api/events",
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
        });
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

  async asset(path: string, mime: string) {
    if (!this.#ready) return { ok: false, status: 503 } as const;
    return this.#read(path, mime, 4 * 1024 * 1024);
  }

  async html(path: string) {
    if (!this.#ready) return { ok: false, status: 503 } as const;
    return this.#read(path, "application/octet-stream", 256 * 1024);
  }

  async attachment(projectId: string, messageId: string, id: string) {
    if (!this.#ready) return { ok: false, status: 503 } as const;
    return this.#read(`/api/bots/${projectId}/attachments/${messageId}/${id}`, "application/octet-stream", 16 * 1024 * 1024);
  }

  #read(path: string, type: string, limit: number, data?: object, deadline = timeout, method?: "PATCH"):
    Promise<{ ok: true; bytes: Buffer } | { ok: false; status: number }> {
    if (!this.#isSocket()) return Promise.resolve({ ok: false, status: 503 });
    const body = data === undefined ? undefined : Buffer.from(JSON.stringify(data));
    if (body && body.length > bodyLimit) return Promise.resolve({ ok: false, status: 413 });
    return new Promise((resolve) => {
      const fail = () => resolve({ ok: false, status: 503 });
      const req = request({
        socketPath: this.socketPath, path, method: method ?? (body ? "POST" : "GET"), agent: false,
        signal: AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(deadline)]),
        headers: { Host: "localhost", Accept: type,
          ...(body && { "Content-Type": "application/json", "Content-Length": body.length }) },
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

function readEvents(res: IncomingMessage, emit: (event: PilotEvent) => void) {
  res.setEncoding("utf8");
  let pending = "";
  res.on("error", () => {});
  res.on("data", (chunk: string) => {
    pending += chunk;
    while (true) {
      const boundary = /\r?\n\r?\n/.exec(pending);
      if (!boundary) break;
      if (boundary.index > eventLimit) { res.destroy(); return; }
      const frame = pending.slice(0, boundary.index);
      pending = pending.slice(boundary.index + boundary[0].length);
      const event = /^event: ?(\w+)$/m.exec(frame)?.[1];
      if (event === "ready" || event === "refresh" || event === "plugins") emit({ type: event });
      if (event === "changed") {
        try {
          const payload = changed.safeParse(JSON.parse(/^data: ?(.*)$/m.exec(frame)?.[1] ?? ""));
          if (payload.success) emit({ type: event, projectIds: payload.data.projectIds });
        } catch { continue; }
      }
    }
    if (pending.length > eventLimit) res.destroy();
  });
}
