// `botling:post`: every request the app page sends. The ORIGIN CHECK comes first and is built here, from the app's
// window ids and the app origin (origin.ts), so no command (local or core) can be reached without it (CS-03, CS-12). Then: schema,
// the renderer's command set, the `via` attribution, and then a local command (registry.ts) or the core.
import type { IpcMainEvent } from "electron";
import {
  MAIN_COMMANDS, RENDERER_COMMANDS, errorResponse, okResponse, parseInbound,
  type Command, type ResponseEnvelope,
} from "../../contract";
import type { ServerClient as CoreClient } from "../../main-v3/server-client";
import { APP_ORIGIN, createAppFrameGuard } from "./origin";
import type { MainCommandTable } from "./table";

const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,213}$/;

/** Validates the optional attribution argument carried beside `botling:post` from `PluginFrameHost` (M5-12b). */
export function parseRequestVia(raw: unknown): { plugin: string } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return null;
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 1 || keys[0] !== "plugin") return null;
  const plugin = (raw as { plugin?: unknown }).plugin;
  if (typeof plugin !== "string" || !PLUGIN_NAME_RE.test(plugin)) return null;
  return { plugin };
}

export interface PostHandlerDeps {
  /** Contents ids of the app's own windows. */
  appContents: ReadonlySet<number>;
  note(entry: string): void;
  core: Pick<CoreClient, "cancel" | "request">;
  commands: MainCommandTable;
  /** A component shot starts no core. */
  shotMode: boolean;
  shotWebSpecs(): unknown;
  /** Startup milestone (`startup-marks.ts`). */
  milestone(name: string, detail?: Record<string, string | number | boolean>): void;
}

export type PostEvent = Pick<IpcMainEvent, "sender" | "senderFrame">;

/** The listener for `botling:post`. */
export function createPostHandler(deps: PostHandlerDeps): (event: PostEvent, raw: unknown, rawVia?: unknown) => void {
  const { note, core, commands } = deps;
  const fromAppFrame = createAppFrameGuard({ appContents: deps.appContents, appOrigin: APP_ORIGIN, note });
  return (event, raw, rawVia) => {
    if (!fromAppFrame(event)) return;
    const parsed = parseInbound(raw);
    const reply = (response: ResponseEnvelope) => { if (!event.sender.isDestroyed()) event.sender.send("botling:message", response); };
    if (!parsed.ok) {
      note(`refused a malformed message: ${parsed.error.code} ${parsed.error.message}`);
      if (parsed.id) reply(errorResponse(parsed.id, parsed.error));
      return;
    }
    const message = parsed.value;
    // Renderer ids are scoped per window so two windows cannot collide in (or cancel) each other's.
    const scoped = (id: string) => `w${event.sender.id}.${id}`.slice(0, 64);
    if ("cancel" in message) {
      core.cancel(scoped(message.cancel));
      return;
    }
    const { id, cmd } = message;
    let validVia: { plugin: string } | undefined;
    if (rawVia !== undefined) {
      const parsedVia = parseRequestVia(rawVia);
      if (!parsedVia) {
        note(`refused a malformed via for ${cmd.type}`);
        reply(errorResponse(id, { code: "bad_request", message: "Malformed request attribution (via)." }));
        return;
      }
      validVia = parsedVia;
    }
    if (!RENDERER_COMMANDS.has(cmd.type)) {
      note(`refused renderer command ${cmd.type}`);
      reply(errorResponse(id, { code: "forbidden", message: `${cmd.type} is not available to the app page.` }));
      return;
    }
    // A component shot starts no core: botling.board's web part (the pins the chat page draws) comes from the built-in plugins folder.
    if (deps.shotMode && cmd.type === "plugins.web") {
      reply(okResponse(id, { specs: deps.shotWebSpecs() }));
      return;
    }
    if (MAIN_COMMANDS.has(cmd.type)) {
      void Promise.resolve().then(() => commands.run(cmd, event.sender, validVia)).then(
        (result) => reply(okResponse(id, result)),
        (error) => {
          const code = (error as { code?: string }).code === "not_found" ? "not_found" : "bad_request";
          reply(errorResponse(id, { code, message: (error as Error).message }));
        },
      );
      return;
    }
    // Startup timing: the app page's first ask, when the answer is ready, and when it is handed to the page's IPC.
    if (cmd.type === "chat.snapshot") deps.milestone("snapshot.request");
    const coreRequest = core.request as (cmd: Command, id?: string, via?: { plugin: string }) => Promise<ResponseEnvelope>;
    void (validVia ? coreRequest.call(core, cmd, scoped(id), validVia) : core.request(cmd, scoped(id))).then((response) => {
      if (cmd.type === "chat.snapshot") deps.milestone("snapshot.first", { ok: response.ok });
      reply({ ...response, id });
      if (cmd.type === "chat.snapshot") deps.milestone("snapshot.replied");
    });
  };
}
