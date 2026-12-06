import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { PilotBridge, PilotEvent, PilotInput, PilotMachineEvent } from "../../src/contract/pilot";
import { pilotFrameOrigin, pilotHtmlOrigin, pilotOrigin, pilotPage } from "../../src/contract/pilot-wire";
import { servePilotAttachment } from "../../src/main-v3/pilot/attachments";
import { pilotConnections } from "../../src/main-v3/pilot/connections";
import { servePilotAsset } from "../../src/main-v3/pilot/frame-assets";
import { servePilotHtml } from "../../src/main-v3/pilot/html-render";
import { pilotIpc } from "../../src/main-v3/pilot/ipc";
import { loadPilotMachines } from "../../src/main-v3/pilot/machines";
import { PilotModel, PilotWrites } from "../../src/renderer/pilot/model";
import { deferred, flush } from "../kernel-driver";

it("loads only validated profile SSH targets and preserves the environment's original target", () => {
  const profile = mkdtempSync(join(tmpdir(), "pilot-machines-"));
  const config = join(profile, "machines.json");
  const machine = { id: "lab", label: "Lab", host: "operator@lab.example", port: 2222, socket: "/private/state/botling.sock" };
  function load(rows: unknown) {
    writeFileSync(config, JSON.stringify(rows));
    return loadPilotMachines(profile, {}).registry;
  }
  try {
    expect(load([machine]).get("lab")).toEqual({
      id: "lab", label: "Lab", target: { host: machine.host, port: "2222", socket: machine.socket },
    });
    for (const bad of [
      { id: ".." }, { id: "a/b" }, { id: "x".repeat(65) }, { id: "local" }, { id: "ssh-env" },
      { label: "" }, { label: "Lab\nOther" }, { host: "-F" }, { host: "operator@lab example" },
      { socket: "state/botling.sock" }, { socket: "/private/../state/botling.sock" },
      { socket: "/private/other.sock" }, { socket: "/private/a%25/botling.sock" },
      { port: 65536 }, { port: "022" }, { command: "sh" },
    ]) {
      const registry = load([{ ...machine, ...bad }]);
      expect([...registry.keys()]).toEqual(["local"]);
      expect(registry.get("local")).toEqual({ id: "local", label: "本機" });
    }
    expect([...load([machine, machine]).keys()]).toEqual(["local"]);
    expect(load([machine, { ...machine, id: "constructor" }]).has("constructor")).toBe(true);
    const machines = Array.from({ length: 33 }, (_, index) => ({ ...machine, id: `lab-${index}` }));
    const supported = machines.slice(0, 32);
    expect([...load(supported).keys()]).toEqual(["local", ...supported.map(({ id }) => id)]);
    expect([...load(machines).keys()]).toEqual(["local"]);

    const env = {
      BOTLING_CORE_V5_SSH_HOST: "old.example",
      BOTLING_CORE_V5_SSH_SOCKET: "/home/operator/botling.sock",
    };
    const { defaultMachine, registry } = loadPilotMachines(profile, env);
    expect(defaultMachine).toBe("ssh-env");
    expect(registry.get(defaultMachine)?.target).toEqual({
      host: "old.example", port: "22", socket: env.BOTLING_CORE_V5_SSH_SOCKET,
    });
    expect(registry.get("local")).toEqual({ id: "local", label: "本機" });
    const outside = join(profile, "other.json");
    writeFileSync(outside, JSON.stringify([machine]));
    rmSync(config);
    symlinkSync(outside, config);
    expect([...loadPilotMachines(profile, {}).registry.keys()]).toEqual(["local"]);
  } finally {
    rmSync(profile, { recursive: true });
  }
});

it("routes identical project IDs and retries by machine and shuts down every opened connection", async () => {
  const exiting = deferred<void>();
  const opening = deferred<boolean>();
  const listening = deferred<void>();
  const offline = new Set<string>();
  const streams = new Map<string, (event: PilotEvent) => void>();
  const listeners = new Set<Parameters<PilotBridge["subscribe"]>[0]>();
  const forwarded = vi.fn();
  const close = vi.fn();
  const stop = vi.fn((id: string) => id === "lab" ? exiting.promise : Promise.resolve());
  const open = vi.fn((id: string) => {
    if (id === "unavailable") return;
    return {
      ready: id === "waiting" ? opening.promise : undefined,
      client: {
        post: async (body: unknown) => {
          forwarded(id, body);
          return offline.has(id) ? { ok: false as const, status: 503 } : { ok: true as const, value: [] };
        },
        asset: async () => ({ ok: true as const, bytes: Buffer.from(id) }),
        attachment: async () => ({ ok: true as const, bytes: Buffer.from(id) }),
        html: async () => ({ ok: true as const, bytes: Buffer.from(id) }),
        subscribe: (emit: (event: PilotEvent) => void) => {
          streams.set(id, emit);
          emit({ type: "ready" });
          if (id === "lab") listening.resolve();
        },
        close: () => close(id),
      },
      stop: () => stop(id),
    };
  });
  const notify = vi.fn((event: PilotMachineEvent) => {
    for (const listener of listeners) listener(event);
  });
  const pool = pilotConnections(open, notify);
  const frame = { url: pilotPage + "#project=demo&surface=chat&machine=lab" };
  const event = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
  const ipc = pilotIpc(1, {
    connect: pool.connect,
    async post(id, input) { return await pool.get(id)?.post(input) ?? { ok: false, status: 503 }; },
    inventory: {
      machines: ["local", "lab", "waiting", "unavailable"].map((id) => ({ id, label: id })),
      defaultMachine: "local",
    },
  });
  const bridge = {
    post: (input: PilotInput, machineId?: string) => ipc.post(event, { input, machineId }),
    connect: async (machineId?: string) => ipc.connect(event, { machineId }),
    subscribe(listener: Parameters<PilotBridge["subscribe"]>[0]) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const local = new PilotModel(bridge);
  const lab = new PilotModel(bridge, "lab");
  const localWrites = new PilotWrites(local);
  const labWrites = new PilotWrites(lab);
  const releaseLocal = local.connect();
  expect(open).toHaveBeenCalledExactlyOnceWith("local");
  await expect(bridge.post({ type: "bots" }, "lab")).resolves.toEqual({ ok: false, status: 503 });
  expect(await ipc.post(event, { machineId: "absent", input: { type: "bots" } })).toEqual({ ok: false, status: 404 });
  for (const machineId of ["../lab", "lab%2f", null]) {
    await expect(ipc.post(event, { machineId, input: { type: "bots" } })).resolves.toEqual({ ok: false, status: 400 });
    expect(() => ipc.connect(event, { machineId })).toThrow();
  }
  expect(() => ipc.connect(event, { machineId: "absent" })).toThrow();
  expect(() => ipc.machines({ ...event, senderFrame: null })).toThrow();
  await expect(ipc.post(event, { input: { type: "bots" }, socket: "/tmp/botling.sock" }))
    .resolves.toEqual({ ok: false, status: 400 });

  const releaseLab = lab.connect();
  await listening.promise;
  ipc.connect(event, {});
  expect(open.mock.calls).toEqual([["local"], ["lab"]]);
  expect(notify).toHaveBeenLastCalledWith({ type: "ready", machineId: "local" });
  ipc.connect(event, { machineId: "unavailable" });
  expect(notify).toHaveBeenLastCalledWith({ type: "offline", machineId: "unavailable" });

  const input = { type: "send", id: "demo", text: "hello", requestId: "lab-request" } satisfies PilotInput;
  offline.add("lab");
  streams.get("lab")?.({ type: "offline" });
  expect(lab.get().online).toBe(false);
  expect(local.get().online).toBe(true);
  await expect(labWrites.run("demo", () => input)).resolves.toEqual({ ok: false, status: 503 });
  expect(localWrites.pending("demo")).toBeUndefined();
  labWrites.setDraft("demo", "lab draft", "");
  localWrites.setDraft("demo", "local draft", "");
  expect(labWrites.draft("demo")).toBe("lab draft");
  expect(localWrites.draft("demo")).toBe("local draft");
  await localWrites.run("demo", () => ({ ...input, requestId: "local-request" }));
  offline.delete("lab");
  await labWrites.run("demo", () => { throw new Error("Retry changed its request"); });
  expect(forwarded.mock.calls.filter(([, body]) => body.type === "send")).toEqual([
    ["lab", input], ["local", { ...input, requestId: "local-request" }], ["lab", input],
  ]);

  for (const id of ["local", "lab"]) {
    expect(await (await servePilotAttachment(new Request(`${pilotOrigin}/attachments/${id}/demo/42/0`), pool.get)).text()).toBe(id);
    const visual = await servePilotHtml(new Request(`${pilotHtmlOrigin}/${id}/demo/${"a".repeat(64)}`), pool.get);
    expect(await visual.text()).toBe(id);
    const base = `${pilotFrameOrigin}/${id}/sample/1/`;
    const asset = await servePilotAsset(new Request(base + "index.html"), pool.get);
    expect(await asset.text()).toBe(id);
    expect(asset.headers.get("Content-Security-Policy")).toContain(`script-src ${base}`);
  }
  for (const [id, status] of [["absent", 503], ["bad%2fid", 404]] as const) {
    expect((await servePilotAttachment(new Request(`${pilotOrigin}/attachments/${id}/demo/42/0`), pool.get)).status).toBe(status);
    expect((await servePilotAsset(new Request(`${pilotFrameOrigin}/${id}/sample/1/index.html`), pool.get)).status).toBe(status);
  }

  ipc.connect(event, { machineId: "waiting" });
  const shutdown = pool.close();
  const done = vi.fn();
  void shutdown.then(done);
  opening.resolve(true);
  await flush();
  ipc.connect(event, { machineId: "lab" });
  expect(close.mock.calls).toEqual([["local"], ["lab"], ["waiting"]]);
  expect(stop.mock.calls).toEqual(close.mock.calls);
  expect(open.mock.calls).toEqual([["local"], ["lab"], ["unavailable"], ["waiting"]]);
  expect(streams.has("waiting")).toBe(false);
  expect(pool.get("local")).toBeUndefined();
  expect(done).not.toHaveBeenCalled();
  exiting.resolve();
  await shutdown;
  expect(pool.close()).toBe(shutdown);
  expect(done).toHaveBeenCalledOnce();
  releaseLab();
  releaseLocal();
});

it("waits for every stop and retries only failed cleanup", async () => {
  const stopFailure = deferred<void>();
  const stopAfterCloseFailure = deferred<void>();
  const stopLocal = vi.fn(async () => {}).mockReturnValueOnce(stopFailure.promise);
  const stopLab = vi.fn(() => stopAfterCloseFailure.promise);
  const closeLocal = vi.fn();
  const closeLab = vi.fn().mockImplementationOnce(() => { throw new Error("Client close failed"); });
  const pool = pilotConnections((id) => ({
    client: {
      post: async () => ({ ok: true, value: [] }),
      asset: async () => ({ ok: true, bytes: Buffer.alloc(0) }),
      attachment: async () => ({ ok: true, bytes: Buffer.alloc(0) }),
      html: async () => ({ ok: true, bytes: Buffer.alloc(0) }),
      subscribe: vi.fn(),
      close: id === "local" ? closeLocal : closeLab,
    },
    stop: id === "local" ? stopLocal : stopLab,
  }), vi.fn());

  pool.connect("local");
  pool.connect("lab");
  const shutdown = pool.close();
  const settled = vi.fn();
  void shutdown.then(settled, settled);
  await flush();
  expect(closeLocal).toHaveBeenCalledOnce();
  expect(closeLab).toHaveBeenCalledOnce();
  expect(stopLocal).toHaveBeenCalledOnce();
  expect(stopLab).toHaveBeenCalledOnce();
  expect(settled).not.toHaveBeenCalled();

  stopFailure.reject(new Error("Stop failed"));
  await flush();
  expect(settled).not.toHaveBeenCalled();
  stopAfterCloseFailure.resolve();
  await expect(shutdown).rejects.toThrow("Pilot connection cleanup failed.");
  const retry = pool.close();
  expect(retry).not.toBe(shutdown);
  await retry;
  expect(closeLocal).toHaveBeenCalledOnce();
  expect(closeLab).toHaveBeenCalledTimes(2);
  expect(stopLocal).toHaveBeenCalledTimes(2);
  expect(stopLab).toHaveBeenCalledOnce();
});
