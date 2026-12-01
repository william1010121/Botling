import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLockHolder } from "../../src/core/store/data-dir-lock";
import { Botlingd } from "../../src/server/botlingd";
import { makeDaemonLifetime } from "../../src/server/botlingd-start";
import { ContentService } from "../../src/server/content";
import { withinBudgetEffect } from "../../src/server/phase-clock";
import { SessionServer, socketAnswers } from "../../src/server/session";
import { botlingdEnv, testRoot } from "../botlingd-harness";
import { desktop } from "../helpers";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

describe("Botlingd scoped lifetime", () => {
  const roots: string[] = [];
  const daemons: Botlingd[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function setup(log: (line: string) => void = () => undefined) {
    const root = testRoot("daemon-scope");
    roots.push(root);
    const dataDir = join(root, "data");
    const options = { env: botlingdEnv(dataDir), outDir: join(desktop, "out"), log, lockWaitMs: 0 };
    async function start() {
      const daemon = await Botlingd.start(options);
      daemons.push(daemon);
      return daemon;
    }
    return { dataDir, socket: join(dataDir, "botlingd.sock"), options, start };
  }

  it("unwinds after content recovery fails, before opening ingress", async () => {
    const { dataDir, socket, options, start } = setup();
    const failure = new Error("content recovery failed");
    const recover = vi.spyOn(ContentService.prototype, "recover").mockRejectedValueOnce(failure);
    const close = vi.spyOn(ContentService.prototype, "close");
    const listen = vi.spyOn(SessionServer.prototype, "listen");

    await expect(Botlingd.start(options)).rejects.toBe(failure);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(listen).not.toHaveBeenCalled();
    expect(existsSync(socket)).toBe(false);
    expect(readLockHolder(dataDir)).toBeNull();

    const daemon = await start();
    expect(await socketAnswers(daemon.paths.socket)).toBe(true);
  });

  it("preserves the startup error when a finalizer also fails", async () => {
    const { dataDir, options } = setup(vi.fn());
    const startupFailure = new Error("content recovery failed");
    const finalizeFailure = new Error("content finalizer failed");
    vi.spyOn(ContentService.prototype, "recover").mockRejectedValueOnce(startupFailure);
    const originalClose = ContentService.prototype.close;
    const close = vi.spyOn(ContentService.prototype, "close").mockImplementationOnce(async function (this: ContentService) {
      await originalClose.call(this);
      throw finalizeFailure;
    });

    await expect(Botlingd.start(options)).rejects.toBe(startupFailure);
    expect(close).toHaveBeenCalledOnce();
    expect(options.log).toHaveBeenCalledWith("stop: content: content finalizer failed");
    expect(readLockHolder(dataDir)).toBeNull();
  });

  it("unwinds sessions when listen binds the socket and then rejects", async () => {
    const { dataDir, socket, options } = setup();
    const failure = new Error("listen failed after binding");
    const originalListen = SessionServer.prototype.listen;
    const originalClose = SessionServer.prototype.close;
    let bound: SessionServer | undefined;
    vi.spyOn(SessionServer.prototype, "listen").mockImplementationOnce(async function (this: SessionServer) {
      await originalListen.call(this);
      bound = this;
      throw failure;
    });
    const close = vi.spyOn(SessionServer.prototype, "close");

    try {
      await expect(Botlingd.start(options)).rejects.toBe(failure);
      expect(close).toHaveBeenCalledOnce();
      expect(existsSync(socket)).toBe(false);
      expect(readLockHolder(dataDir)).toBeNull();
    } finally {
      if (bound && existsSync(socket)) await originalClose.call(bound);
    }
  });

  it("keeps another listener reachable when start refuses its Unix socket", async () => {
    const { dataDir, options } = setup();
    const socket = join(dataDir, "..", "foreign.sock");
    options.env.BOTLING_SERVER_SOCKET = socket;
    const foreign = createServer((client) => client.end());
    await new Promise<void>((resolve, reject) => {
      foreign.once("error", reject);
      foreign.listen(socket, resolve);
    });

    try {
      await expect(Botlingd.start(options)).rejects.toThrow("another botlingd answers on");
      expect(await socketAnswers(socket)).toBe(true);
      expect(readLockHolder(dataDir)).toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) => foreign.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("closes a bound socket and releases the lock after late startup fails", async () => {
    const failure = new Error("startup failed after the listener was ready");
    const { dataDir, socket, options, start } = setup((line) => {
      if (line.startsWith("started:")) throw failure;
    });
    const listen = vi.spyOn(SessionServer.prototype, "listen");
    const close = vi.spyOn(SessionServer.prototype, "close");

    await expect(Botlingd.start(options)).rejects.toBe(failure);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(existsSync(socket)).toBe(false);
    expect(readLockHolder(dataDir)).toBeNull();

    options.log = () => undefined;
    const daemon = await start();
    expect(await socketAnswers(daemon.paths.socket)).toBe(true);
  });

  it("leaves a pre-existing file alone when listen refuses the socket path", async () => {
    const { dataDir, socket, options, start } = setup();
    const first = await start();
    await first.stop();
    writeFileSync(socket, "other owner");

    await expect(Botlingd.start(options)).rejects.toThrow("exists and is not a socket");
    expect(readFileSync(socket, "utf8")).toBe("other owner");
    expect(readLockHolder(dataDir)).toBeNull();
  });

  it("holds the data lock until server store close settles", async () => {
    const { dataDir, start } = setup();
    const daemon = await start();
    const closing = deferred();
    const finishClose = deferred();
    const originalClose = daemon.store.close.bind(daemon.store);
    vi.spyOn(daemon.store, "close").mockImplementationOnce(async () => {
      closing.resolve();
      await finishClose.promise;
      await originalClose();
    });

    const stopping = daemon.stop();
    try {
      await Promise.race([closing.promise, stopping]);
      expect(readLockHolder(dataDir)?.pid).toBe(process.pid);
    } finally {
      finishClose.resolve();
      await stopping;
    }
    expect(readLockHolder(dataDir)).toBeNull();
  });

  it("keeps the server store open through bot durability and bot store close", async () => {
    const { start } = setup();
    const daemon = await start();
    const makingDurable = deferred();
    const finishDurability = deferred();
    const closingBots = deferred();
    const finishBots = deferred();
    const durable = daemon.stores.durable.bind(daemon.stores);
    const closeBots = daemon.stores.close.bind(daemon.stores);
    const closeStore = vi.spyOn(daemon.store, "close");
    vi.spyOn(daemon.stores, "durable").mockImplementationOnce(async () => {
      makingDurable.resolve();
      await finishDurability.promise;
      await durable();
    });
    vi.spyOn(daemon.stores, "close").mockImplementationOnce(async () => {
      closingBots.resolve();
      await finishBots.promise;
      await closeBots();
    });

    const stopping = daemon.stop();
    try {
      await Promise.race([makingDurable.promise, stopping]);
      expect(closeStore).not.toHaveBeenCalled();
      finishDurability.resolve();
      await Promise.race([closingBots.promise, stopping]);
      expect(closeStore).not.toHaveBeenCalled();
    } finally {
      finishDurability.resolve();
      finishBots.resolve();
      await stopping;
    }
    expect(closeStore).toHaveBeenCalledOnce();
  });

  it("shares one shutdown across callers, keeps the lock through draining and closes the store after a failure", async () => {
    const { dataDir, socket, start } = setup();
    const daemon = await start();
    const shutdown = daemon.core.shutdown.bind(daemon.core);
    const draining = deferred();
    const finishDrain = deferred();
    const failure = new Error("core drain failed");
    const close = vi.spyOn(daemon.store, "close");
    const drain = vi.spyOn(daemon.core, "shutdown").mockImplementationOnce(async () => {
      draining.resolve();
      await finishDrain.promise;
      await shutdown();
      throw failure;
    });

    const stopping = daemon.stop();
    // Observe the rejection even if an assertion fails before we let the drain finish.
    const rejected = expect(stopping).rejects.toBe(failure);
    try {
      await draining.promise;
      expect(daemon.stop()).toBe(stopping);
      expect(existsSync(socket)).toBe(false);
      expect(readLockHolder(dataDir)?.pid).toBe(process.pid);
      expect(close).not.toHaveBeenCalled();
    } finally {
      finishDrain.resolve();
      await rejected;
    }
    expect(daemon.stop()).toBe(stopping);
    expect(drain).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(readLockHolder(dataDir)).toBeNull();
  });
});

describe("botlingd network stop budget", () => {
  afterEach(() => vi.useRealTimers());

  it("stops waiting at the deadline and handles a later rejection of the close", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const close = deferred();
    const run = vi.fn(() => close.promise);
    const log = vi.fn();
    const waiting = Effect.runPromise(withinBudgetEffect(Date.now() + 50, "sessions", run, log));

    await vi.advanceTimersByTimeAsync(50);
    expect(await waiting).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("stop: sessions did not finish within the network budget; going on without it");
    close.reject(new Error("private socket error detail"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(log).toHaveBeenLastCalledWith("stop: sessions failed after the network budget expired");
  });

  it("starts the shared budget after prune drains and charges time spent waiting for backups", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const prune = deferred();
    const backups = deferred();
    const sessions = deferred();
    const backupStarted = deferred();
    const closeStarted = deferred();
    const log = vi.fn();
    const stopping = Effect.runPromise(Effect.gen(function* () {
      const lifetime = yield* makeDaemonLifetime(log, () => 50);
      yield* lifetime.acquire("prune", Effect.void, "prune", () => prune.promise);
      yield* lifetime.acquire("backups", Effect.void, "daily backups", () => {
        backupStarted.resolve();
        return backups.promise;
      });
      yield* lifetime.acquire("sessions", Effect.void, "sessions", () => {
        closeStarted.resolve();
        return sessions.promise;
      });
      yield* lifetime.stop;
    }));

    await vi.advanceTimersByTimeAsync(100);
    prune.resolve();
    await backupStarted.promise;
    await vi.advanceTimersByTimeAsync(20);
    backups.resolve();
    await closeStarted.promise;
    await vi.advanceTimersByTimeAsync(29);
    expect(log.mock.calls.flat()).not.toContain("stopped");
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(log).toHaveBeenCalledWith("stop: sessions did not finish within the network budget; going on without it");
    sessions.resolve();
  });

  it("counts a late session close failure that arrives while the core is draining", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const sessions = deferred();
    const draining = deferred();
    const finishDrain = deferred();
    const failureLogged = deferred();
    const message = "stop: sessions failed after the network budget expired";
    const log = vi.fn((line: string) => { if (line === message) failureLogged.resolve(); });
    const stopping = Effect.runPromise(Effect.gen(function* () {
      const lifetime = yield* makeDaemonLifetime(log, () => 50);
      yield* lifetime.acquire("sessions", Effect.void, "sessions", () => sessions.promise);
      yield* lifetime.finalize("core", "core", () => {
        draining.resolve();
        return finishDrain.promise;
      });
      yield* lifetime.stop;
    }));
    const outcome = stopping.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(50);
    await draining.promise;
    try {
      sessions.reject(new Error("private socket error detail"));
      await failureLogged.promise;
    } finally {
      finishDrain.resolve();
    }
    expect(await outcome).toEqual(new Error(message));
    expect(log).toHaveBeenLastCalledWith("stopped with 1 failure(s)");
  });

  it("clears the alarm when the close finishes before the deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const log = vi.fn();
    const closed = await Effect.runPromise(withinBudgetEffect(Date.now() + 50, "sessions", () => undefined, log));
    expect(closed).toBe(true);
    expect(log).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
