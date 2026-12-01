// Drives the file-backed core's regular request and event contract without a core child.
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as wait } from "node:timers/promises";
import { errorResponse, PROTOCOL_VERSION, type Inbound } from "../../src/contract";
import { setBrowserBridge } from "../../src/core/browser-tools";
import { coreProcessOptions, plainHostNode } from "../../src/core/core-process";
import { installSignalHandlers } from "../../src/core/main-signals";
import { configureNotes, setNoteBots } from "../../src/core/note-tools";
import { setPluginTags } from "../../src/core/reply";
import { Core } from "../../src/core/server";
import { Client } from "../../src/renderer/client";
import { desktop, fakeCli, fakeCodex } from "../helpers";

interface InProcessOptions {
  dataDir: string;
  engine: "fake";
  /** The built plugins and their host are opt-in; ordinary tests need no build. */
  plugins?: { outDir?: string; builtIns?: string };
  env?: Readonly<Record<string, string>>;
}

// These settings bypass coreProcessOptions and read the worker's process.env.
const processEnvOnly = [
  "BOTLING_MONITOR_GRACE_MS",
  "BOTLING_GIT_PATH",
  "BOTLING_PLAIN_SHELL",
  "BOTLING_AGY_ACP_PATH",
  "BOTLING_CLAUDE_PATH",
  "BOTLING_CODEX_PATH",
  "BOTLING_APP_VERSION",
];

// Core configures Note, browser and reply-tag hooks for one core per process.
// Vitest isolates files. Within a file a core must stop before another starts.
let running = false;

function resetHooks() {
  configureNotes({});
  setNoteBots(() => []);
  setBrowserBridge(null);
  setPluginTags([]);
}

export function startCoreInProcess({ dataDir, engine, plugins, env }: InProcessOptions) {
  if (running) throw new Error("Stop the previous in-process core before starting another.");
  const unsupported = env && processEnvOnly.filter((key) => Object.hasOwn(env, key));
  if (unsupported?.length) {
    throw new Error(`In-process core cannot override process.env keys: ${unsupported.join(", ")}.`);
  }
  let receive: ((message: unknown) => void) | undefined;
  const deliver = (message: unknown) => receive?.(structuredClone(message));
  const pending = new Set<string>();
  let closed = false;
  const client = new Client({
    protocol: PROTOCOL_VERSION,
    subscribe(listener) {
      receive = listener;
      return () => { receive = undefined; };
    },
    post(message) {
      // Client is the only caller of this bridge. Core.receive still validates every envelope.
      const envelope = structuredClone(message) as Inbound;
      if (closed) {
        if ("id" in envelope) deliver(errorResponse(envelope.id, { code: "cancelled", message: "The core has stopped." }));
        return;
      }
      if ("id" in envelope) pending.add(envelope.id);
      core.receive(envelope);
    },
  });

  const coreEnv = {
    BOTLING_FAKE_CLI: fakeCli,
    BOTLING_FAKE_CODEX: fakeCodex,
    BOTLING_ROUTINE_TICK_MS: "0",
    ...env,
    BOTLING_AGENT: engine,
    BOTLING_BUILTIN_PLUGINS: plugins?.builtIns,
  };
  const options = coreProcessOptions({
    env: coreEnv,
    dataDir,
    outDir: plugins?.outDir ?? join(desktop, "out"),
    log: () => {},
    node: plugins ? plainHostNode(coreEnv) : null,
    sealer: null,
    app: null,
    emit(message) {
      if ("id" in message) pending.delete(message.id);
      deliver(message);
    },
  });

  let core: Core;
  running = true;
  try {
    core = new Core({ ...options, plugins: plugins ? options.plugins : null });
  } catch (error) {
    try { resetHooks(); } finally { running = false; }
    throw error;
  }

  let failure = "";
  let quit: () => void;
  const exited = new Promise<number>((resolve) => {
    quit = installSignalHandlers({
      core,
      // The Vitest worker owns the module-level runtime (whose only layer is the logger).
      // Disposing it here would disable Effect calls for the next core in this worker.
      disposeAppRuntime: async () => {},
      log: options.log ?? (() => {}),
      wait,
      process: {
        on() {}, // The test explicitly stops the core; it never installs process listeners.
        exit: resolve,
        stderr: { write: (message) => { failure = message.trim(); } },
      },
    });
  });

  let stopping: Promise<void> | undefined;
  function stop() {
    return stopping ??= (async () => {
      closed = true;
      for (const id of pending) core.receive({ v: PROTOCOL_VERSION, cancel: id });
      // Let startup microtasks settle before stopping services they may start.
      await nextTurn();
      quit();
      try {
        if (await exited !== 0) throw new Error(failure || "Core shutdown failed.");
      } finally {
        try { resetHooks(); } finally { running = false; }
      }
    })();
  }

  return { client, stop };
}
