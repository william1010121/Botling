// The real connection behind `V5CoreClient` (plan §3.2): the Pilot window's own pieces, reused as they are. One local
// machine through `pilotConnections` (its ready/offline status and SSE subscription), `PilotSocket` on Core v5's Unix
// socket (asking for its live turn frames), and the app-managed Core v5 sidecar (`sidecarSpec` / `startSidecar`, stopped
// when the window closes), or an outside Core v5 when `BOTLING_CORE_V5_EXTERNAL_STATE` names its state folder. Files the
// chat shows are kept in `<dataDir>/v5-adapter/files`, named by their SHA-256 (`fileCache`). The build's v3 built-in plugins
// (`<out>/builtin-plugins`, a packaged app's `<resources>/builtin-plugins`) are read once for the plugin list, and v3's own
// `DoctorModel` and `SkillsService` answer Settings → Doctor and Skills over the window's settings file.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { EventEnvelope } from "../../contract";
import type { PilotEvent, PilotLiveFrame, PilotMachineEvent } from "../../contract/pilot";
import { localPilotConnection, pilotConnections } from "../pilot/connections";
import { pilotDirs, pilotSocket, privateDirectory } from "../pilot/paths";
import { pilotRuntime, sidecarSpec, startSidecar } from "../pilot/sidecar";
import { PilotSocket } from "../pilot/socket";
import { agyRuntimeStatus } from "../../core/agy-runtime-settings";
import { Doctor, DoctorModel } from "../../core/doctor";
import { errorText } from "../../core/error-text";
import { readSettings } from "../../core/settings";
import { SkillsService } from "../../core/skills-service";
import { V5CoreClient, type FileCache, type V5Connection, type V5Event } from "./client";
import { LocalStore, localStoreFiles } from "./local-store";
import { readBuiltinPlugins, type BuiltinScan } from "./plugins-bridge";

const MACHINE = "local";

export interface SidecarOptions {
  env: NodeJS.ProcessEnv;
  /** The window's data folder; Core v5's own folders go in `<dataDir>/core-v5` unless `BOTLING_CORE_V5_DATA_DIR` names one. */
  dataDir: string;
  /** The built `out/` folder (an unpacked run finds `core-v5/` beside the checkout's `desktop/`). */
  out: string;
  /** `process.resourcesPath` of a packaged app (its bundled Core v5 runtime and Node). */
  resources?: string;
  audit: (entry: string) => void;
}

export function sidecarConnection(options: SidecarOptions): (emit: (event: V5Event) => void) => V5Connection {
  return (emit) => {
    const external = options.env.BOTLING_CORE_V5_EXTERNAL_STATE;
    // The socket this window opened (one local machine); the pool still says whether it is connected.
    let socket: PilotSocket | undefined;
    const live = { onLive: (frame: PilotLiveFrame) => emit({ type: "live", frame }) };
    const pool = pilotConnections(() => {
      try {
        if (external !== undefined) {
          if (!isAbsolute(external)) throw new Error("BOTLING_CORE_V5_EXTERNAL_STATE must be absolute.");
          socket = new PilotSocket(pilotSocket(external), 500, undefined, live);
          return { client: socket };
        }
        const root = resolve(options.env.BOTLING_CORE_V5_DATA_DIR || join(options.dataDir, "core-v5"));
        if (!isAbsolute(root)) throw new Error("The Core v5 data folder must be absolute.");
        mkdirSync(dirname(root), { recursive: true });
        const dirs = pilotDirs(root);
        const runtime = pilotRuntime(options.out, options.resources);
        const client = socket = new PilotSocket(pilotSocket(dirs.state), 500, undefined, live);
        return localPilotConnection(client, () => startSidecar(sidecarSpec(options.env, runtime.root, {
          state: dirs.state, workspace: dirs.workspace, profile: dirs.profile,
        }, runtime.node)));
      } catch (error) {
        options.audit(`Core v5 could not be opened: ${errorText(error)}`);
        return undefined;
      }
    }, (event) => emit(localEvent(event)));
    return {
      connect: () => pool.connect(MACHINE),
      post: async (input) => {
        const client = pool.get(MACHINE);
        return client ? client.post(input) : { ok: false, status: 503 };
      },
      upload: async (projectId, file) => (pool.get(MACHINE) && socket ? socket.upload(projectId, file) : { ok: false, status: 503 }),
      download: async (projectId, messageId, position) => {
        const client = pool.get(MACHINE);
        return client ? client.attachment(projectId, String(messageId), String(position)) : { ok: false, status: 503 };
      },
      close: () => pool.close(),
    };
  };
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf",
};

/**
 * Local copies of files, named `<sha256>.<ext>` in `dir` (private: this user's, 0700, not a symlink; else refused). A copy
 * is created under its final name with O_EXCL | O_NOFOLLOW and checked to be a regular file before it is written; one
 * already there is used when it is a regular file of the same size (the name is its content's hash), and a regular file
 * of another size (a write cut off) is written again. Anything else under the name (a symlink, a folder) is refused.
 */
export function fileCache(dir: string): FileCache {
  // This user's own folder, mode 0700, not a symlink (pilot/paths.ts `privateDirectory`); its parent is made on first use.
  const folder = () => {
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    privateDirectory(dir, true);
  };
  return {
    keep(bytes, type) {
      folder();
      const ext = Object.hasOwn(EXTENSIONS, type) ? EXTENSIONS[type]! : type.startsWith("text/") ? "txt" : "bin";
      const target = join(dir, `${createHash("sha256").update(bytes).digest("hex")}.${ext}`);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let fd: number;
        try {
          fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const existing = lstatSync(target);
          if (!existing.isFile() || existing.uid !== process.getuid?.()) throw new Error("A file in the cache folder is not what its name says.");
          if (existing.size === bytes.length) return target;
          unlinkSync(target);
          continue;
        }
        try {
          if (!fstatSync(fd).isFile()) throw new Error("The cache file is not a regular file.");
          let at = 0;
          while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at);
        } catch (error) {
          closeSync(fd);
          rmSync(target, { force: true });
          throw error;
        }
        closeSync(fd);
        return target;
      }
      throw new Error("The cache file could not be written.");
    },
  };
}

/** One machine here: its events without the machine id. */
function localEvent(event: PilotMachineEvent): PilotEvent {
  if (event.type === "changed") return { type: "changed", projectIds: event.projectIds };
  if (event.type === "ready") return event.surfaces ? { type: "ready", surfaces: true } : { type: "ready" };
  return { type: event.type };
}

export interface CreateV5Options extends SidecarOptions {
  onEvent: (envelope: EventEnvelope) => void;
}

/** The folder of the build's v3 built-in plugins: `BOTLING_BUILTIN_PLUGINS` when absolute (as botlingd takes it), else the build's. */
export function builtinPluginsDir(options: Pick<SidecarOptions, "env" | "out" | "resources">): string {
  const named = options.env.BOTLING_BUILTIN_PLUGINS;
  if (named && isAbsolute(named)) return named;
  return join(options.resources ?? options.out, "builtin-plugins");
}

/** Reads the built-ins once, on first use (they change only with a new build). */
export function builtinsOnce(dir: string, read: (dir: string) => BuiltinScan = readBuiltinPlugins): () => BuiltinScan {
  let scan: BuiltinScan | null = null;
  return () => (scan ??= read(dir));
}

/** The client main.ts makes when `BOTLING_FRONTEND_CORE=v5`; the window's own state goes in `<dataDir>/v5-adapter`. */
export function createV5CoreClient(options: CreateV5Options): V5CoreClient {
  let store: LocalStore;
  try {
    store = new LocalStore(localStoreFiles(join(options.dataDir, "v5-adapter")));
  } catch (error) {
    // The settings cannot be kept: the window still runs on defaults (nothing is written) and says why in the log.
    options.audit(`v5 adapter settings folder unusable, running on defaults: ${errorText(error)}`);
    store = new LocalStore(null);
  }
  const settingsFile = join(options.dataDir, "v5-adapter", "settings.json");
  return new V5CoreClient({
    onEvent: options.onEvent, audit: options.audit, connection: sidecarConnection(options), store,
    files: fileCache(join(options.dataDir, "v5-adapter", "files")),
    builtins: builtinsOnce(builtinPluginsDir(options)),
    doctor: (changed) => new DoctorModel(new Doctor({ agy: () => agyRuntimeStatus(readSettings(settingsFile), options.dataDir) }), changed),
    // Core v5's plugins bring no skill folders to this window yet: only the user's, the common and the special skills show.
    skills: (bots) => new SkillsService({ dataDir: options.dataDir, settingsFile, bots, pluginRoots: () => [], log: options.audit }),
  });
}
