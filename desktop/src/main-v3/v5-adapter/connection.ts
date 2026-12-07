// The real connection behind `V5CoreClient` (plan §3.2): the Pilot window's own pieces, reused as they are. One local
// machine through `pilotConnections` (its ready/offline status and SSE subscription), `PilotSocket` on Core v5's Unix
// socket (asking for its live turn frames), and the app-managed Core v5 sidecar (`sidecarSpec` / `startSidecar`, stopped
// when the window closes), or an outside Core v5 when `BOTLING_CORE_V5_EXTERNAL_STATE` names its state folder. Files the
// chat shows are kept in `<dataDir>/v5-adapter/files`, named by their SHA-256 (`fileCache`). The build's v3 built-in plugins
// (`<out>/builtin-plugins`, a packaged app's `<resources>/builtin-plugins`) are read once for the plugin list, and v3's own
// `DoctorModel` and `SkillsService` answer Settings → Doctor and Skills over the window's settings file. The machines of
// `machines.json` (SSH, through `startSshForward`) can be put on screen one at a time (Phase 3.4), the app-managed sidecar
// restarted in place (`restartLocalSidecar`), and the window's page reloaded (Reload UI, as View → Force Reload does).
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { EventEnvelope } from "../../contract";
import { z } from "zod";
import { pilotId, type PilotEvent, type PilotLiveFrame, type PilotMachineEvent } from "../../contract/pilot";
import { localPilotConnection, pilotConnections } from "../pilot/connections";
import { loadPilotMachines } from "../pilot/machines";
import { pilotDirs, pilotSocket, privateDirectory } from "../pilot/paths";
import { pilotRuntime, sidecarSpec, startSidecar } from "../pilot/sidecar";
import { PilotSocket } from "../pilot/socket";
import { startSshForward, validateSshTarget } from "../pilot/ssh";
import { stateFile } from "../../core/state-file";
import { agyRuntimeStatus } from "../../core/agy-runtime-settings";
import { Doctor, DoctorModel } from "../../core/doctor";
import { errorText } from "../../core/error-text";
import { readSettings } from "../../core/settings";
import { SkillsService } from "../../core/skills-service";
import { boardComponents } from "./board-components";
import { V5CoreClient, type FileCache, type V5Connection, type V5Event } from "./client";
import { htmlRenderPath } from "./html-renders";
import { LocalStore, localStoreFiles } from "./local-store";
import { electronUtilityOf, loadElectron } from "../../server/packaged-electron";
import { createUtilityHostLauncher } from "../../server/utility-process";
import { SHIPPED_PROGRAM_GRANTS } from "./plugin-data";
import { InstalledPlugins } from "./installed-plugins";
import { PluginPrograms } from "./plugin-programs";
import { PluginCompat } from "./plugin-compat";
import { readBuiltinPlugins, type BuiltinScan } from "./plugins-bridge";
import { Refused, type MachineInput } from "./v5-exclusives";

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
    // The socket this window opened on the local machine; the pool still says whether it is connected.
    let socket: PilotSocket | undefined;
    // The machine on screen: only its events reach the client; the others' connections stay open, unheard, until close.
    let active = MACHINE;
    let closed = false;
    const online = new Map<string, boolean>();
    const live = { onLive: (frame: PilotLiveFrame) => { if (active === MACHINE) emit({ type: "live", frame }); } };
    let dirs: ReturnType<typeof pilotDirs> | undefined;
    const coreDirs = () => {
      if (dirs) return dirs;
      const root = resolve(options.env.BOTLING_CORE_V5_DATA_DIR || join(options.dataDir, "core-v5"));
      if (!isAbsolute(root)) throw new Error("The Core v5 data folder must be absolute.");
      mkdirSync(dirname(root), { recursive: true });
      return (dirs = pilotDirs(root));
    };
    // machines.json beside Core v5's profile (the Pilot window's own file): read on first use and after each change here.
    let registry: Map<string, PilotMachineEntry> | null = null;
    const machines = () => {
      if (registry) return registry;
      try { registry = loadPilotMachines(coreDirs().profile, options.env).registry; } catch (error) {
        options.audit(`Core v5 machines not read, the local machine only: ${errorText(error)}`);
        registry = new Map([[MACHINE, { id: MACHINE, label: LOCAL_LABEL }]]);
      }
      return registry;
    };
    const file = () => machinesFile(coreDirs().profile);
    const pool = pilotConnections((machineId) => {
      try {
        if (machineId !== MACHINE) {
          const target = machines().get(machineId)?.target;
          if (!target) return undefined;
          const forward = startSshForward(coreDirs().runtime, target);
          return { client: new PilotSocket(forward.socketPath, undefined, forward), stop: forward.close };
        }
        if (external !== undefined) {
          if (!isAbsolute(external)) throw new Error("BOTLING_CORE_V5_EXTERNAL_STATE must be absolute.");
          socket = new PilotSocket(pilotSocket(external), 500, undefined, live);
          return { client: socket };
        }
        const local = coreDirs();
        const runtime = pilotRuntime(options.out, options.resources);
        const client = socket = new PilotSocket(pilotSocket(local.state), 500, undefined, live);
        return localPilotConnection(client, () => {
          const spec = sidecarSpec(options.env, runtime.root, {
            state: local.state, workspace: local.workspace, profile: local.profile, adapter: true,
          }, runtime.node);
          const launch = options.resources ? join(runtime.root, "note-launch.mjs") : join(options.out, "notes", "launch.mjs");
          return startSidecar({ ...spec, args: [launch, ...spec.args] }, options.audit);
        });
      } catch (error) {
        options.audit(`Core v5 on ${JSON.stringify(machineId)} could not be opened: ${errorText(error)}`);
        return undefined;
      }
    }, (event) => {
      if (event.type === "ready" || event.type === "offline") online.set(event.machineId, event.type === "ready");
      if (event.machineId === active) emit(machineEvent(event));
    });
    return {
      connect: () => pool.connect(active),
      post: async (input) => {
        const client = pool.get(active);
        return client ? client.post(input) : { ok: false, status: 503 };
      },
      note: (input) => active === MACHINE && socket && pool.get(MACHINE)
        ? socket.note(input) : Promise.resolve({ ok: false as const, status: 403 }),
      noteAsset: (id, name) => active === MACHINE && socket && pool.get(MACHINE)
        ? socket.noteAsset(id, name) : Promise.resolve({ ok: false as const, status: 403 }),
      upload: async (projectId, file) => (active === MACHINE && pool.get(MACHINE) && socket ? socket.upload(projectId, file) : { ok: false, status: 503 }),
      download: async (projectId, messageId, position) => {
        const client = pool.get(active);
        return client ? client.attachment(projectId, String(messageId), String(position)) : { ok: false, status: 503 };
      },
      html: async (projectId, renderId) => {
        // Only a project id and a 64-hex render id form the path (L-006); Core v5 answers 404 for another project's render.
        const path = htmlRenderPath(projectId, renderId);
        if (path === null) return { ok: false, status: 400 };
        const client = pool.get(active);
        return client ? client.html(path) : { ok: false, status: 503 };
      },
      machines: () => {
        let listed = new Set<string>();
        try { listed = new Set(file().rows().map((row) => row.id)); } catch (error) {
          options.audit(`machines.json not read: ${errorText(error)}`);
        }
        return {
          machines: [...machines().values()].map((one) => ({ id: one.id, label: one.label, online: online.get(one.id) ?? false, removable: listed.has(one.id) })),
          active,
        };
      },
      use: (machineId) => {
        if (!machines().has(machineId)) throw new Refused("not_found", `No machine ${JSON.stringify(machineId)}.`);
        active = machineId;
        pool.connect(machineId);
      },
      addMachine: (input) => {
        if (machines().has(input.id)) throw new Refused("conflict", `A machine ${JSON.stringify(input.id)} is listed already.`);
        file().add(input);
        registry = null;
        if (!machines().has(input.id)) throw new Refused("bad_request", "machines.json was written but its machines could not be read back.");
      },
      removeMachine: (machineId) => {
        if (machineId === active) throw new Refused("conflict", "This machine is on screen; switch to another one first.");
        file().remove(machineId);
        registry = null;
        // Its SSH tunnel goes with it: a machine added again under the same id opens a new one to its new target.
        online.delete(machineId);
        pool.disconnect(machineId).catch((error: unknown) => {
          options.audit(`Core v5 connection to ${JSON.stringify(machineId)} did not close cleanly: ${errorText(error)}`);
        });
      },
      restartCore: () => {
        if (external !== undefined) return "Core v5 runs outside this app (BOTLING_CORE_V5_EXTERNAL_STATE); restart it there.";
        if (active !== MACHINE) return "Another machine is on screen; only the local Core v5 restarts from here.";
        return () => pool.restartLocalSidecar(() => !closed);
      },
      close: () => { closed = true; return pool.close(); },
    };
  };
}

type PilotMachineEntry = ReturnType<typeof loadPilotMachines>["registry"] extends Map<string, infer T> ? T : never;
const LOCAL_LABEL = "本機";
/** The ids the machine loader keeps for itself (the local machine, the SSH machine of the launch environment). */
const RESERVED_MACHINES = new Set([MACHINE, "ssh-env"]);
const MACHINE_LABEL = /^[^\u0000-\u001f\u007f]+$/u;
/** A machines.json row as the loader reads it (pilot/machines.ts), before its SSH target is checked. */
const MachineFileRow = z.strictObject({
  id: pilotId, label: z.string().min(1).max(80).regex(MACHINE_LABEL), host: z.string(), port: z.union([z.string(), z.int()]).optional(), socket: z.string(),
});
const MachineFile = z.array(MachineFileRow).max(32);
export type MachineFileRow = z.infer<typeof MachineFileRow>;

/**
 * The machines.json in `profile` that the Pilot window's `loadPilotMachines` reads: its rows, and adding or removing one. A new
 * row passes the loader's own checks first (`validateSshTarget`: a plain host, a port, an absolute socket path ending in
 * `/botling.sock`), so one bad row never makes the loader drop the whole file. Writes are `stateFile`'s (atomic, symlink-checked).
 */
export function machinesFile(profile: string) {
  const store = stateFile({ path: join(profile, "machines.json"), schema: MachineFile, fallback: () => [], onCorrupt: "fallback" });
  return {
    rows: (): MachineFileRow[] => store.read(),
    add(input: MachineInput): void {
      if (RESERVED_MACHINES.has(input.id) || !pilotId.safeParse(input.id).success) throw new Refused("bad_request", "Not a machine id this window can use.");
      const label = input.label.trim();
      if (!label || label.length > 80 || !MACHINE_LABEL.test(label)) throw new Refused("bad_request", "A machine's name is one line of at most 80 characters.");
      const target = validateSshTarget(input.host.trim(), input.socket.trim(), input.port.trim());
      if (!target) throw new Refused("bad_request", "Not an SSH machine this window can use (user@host, a port, and an absolute socket path ending in /botling.sock).");
      const rows = store.read();
      if (rows.some((row) => row.id === input.id)) throw new Refused("conflict", `A machine ${JSON.stringify(input.id)} is listed already.`);
      if (rows.length >= 32) throw new Refused("bad_request", "machines.json holds at most 32 machines.");
      store.write([...rows, { id: input.id, label, host: target.host, port: target.port, socket: target.socket }]);
    },
    remove(id: string): void {
      const rows = store.read();
      if (!rows.some((row) => row.id === id)) throw new Refused("not_found", "Only a machine added in machines.json can be removed.");
      store.write(rows.filter((row) => row.id !== id));
    },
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

/** The machine on screen's events, without its id (surfaces only ever on the local machine: SSH refuses them). */
function machineEvent(event: PilotMachineEvent): PilotEvent {
  if (event.type === "note") return { type: "note", note: event.note };
  if (event.type === "changed") return { type: "changed", projectIds: event.projectIds };
  if (event.type === "ready") return event.surfaces ? { type: "ready", surfaces: true } : { type: "ready" };
  if (event.type === "offline") return event.reason ? { type: "offline", reason: event.reason } : { type: "offline" };
  return { type: event.type };
}

export interface CreateV5Options extends SidecarOptions {
  onEvent: (envelope: EventEnvelope) => void;
  /** Reloads the window's page (Reload UI); absent: every window's page, ignoring the cache, as View → Force Reload does. */
  reloadUi?: () => Promise<boolean>;
}

/** Every window's page again, ignoring the cache, a moment after the frame that asked has had its answer. */
async function reloadWindows(): Promise<boolean> {
  const { BrowserWindow } = await import("electron");
  const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
  setTimeout(() => { for (const window of windows) if (!window.isDestroyed()) window.webContents.reloadIgnoringCache(); }, 150);
  return windows.length > 0;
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
  const pluginsDir = builtinPluginsDir(options);
  const builtins = builtinsOnce(pluginsDir);
  const shipped = join(options.resources ?? options.out, "builtin-plugins");
  // The environment override is for web testing. Only a build's own plugin directory grants execution.
  const utility = pluginsDir === shipped ? electronUtilityOf(loadElectron()) : undefined;
  // import-rehearsal --seed-pin-area seeds mapped Pin Area books here before the isolated adapter starts.
  const dataRoot = join(options.dataDir, "v5-adapter", "plugin-data");
  const installed = utility ? new InstalledPlugins(options.dataDir, () => new Set(builtins().plugins.map(({ name }) => name))) : undefined;
  return new V5CoreClient({
    onEvent: options.onEvent, audit: options.audit, connection: sidecarConnection(options), store, reloadUi: options.reloadUi ?? reloadWindows, virtualPlugins: true,
    files: fileCache(join(options.dataDir, "v5-adapter", "files")),
    builtins,
    board: boardComponents(options.dataDir, shipped, undefined, options.audit),
    // The v3 built-ins' web parts (their chat page parts, views and stylesheets), read from the same folder (Phase 4).
    compat: (changed, program, local, marked) => new PluginCompat({ dir: pluginsDir, builtins, audit: options.audit, changed, program, installed, local, marked }),
    ...(utility ? {
      programs: (world, methods) => new PluginPrograms({
        shipped, dataRoot, script: join(options.out, "host", "host.mjs"),
        node: { command: "", launch: createUtilityHostLauncher({ ...utility, log: options.audit }).launch },
        grants: SHIPPED_PROGRAM_GRANTS, installed, audit: options.audit,
      }, world, methods),
    } : {}),
    doctor: (changed) => new DoctorModel(new Doctor({ agy: () => agyRuntimeStatus(readSettings(settingsFile), options.dataDir) }), changed),
    // Show approved plugin skills in the window. Engine discovery is owned by the Core v5 daemon.
    skills: (bots) => new SkillsService({ dataDir: options.dataDir, settingsFile, bots, pluginRoots: () => installed?.skillRoots() ?? [], log: options.audit }),
  });
}
