import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { PilotInput } from "../../src/contract/pilot";
import { pilotPage } from "../../src/contract/pilot-wire";
import { pilotIpc } from "../../src/main-v3/pilot/ipc";
import { PilotSocket } from "../../src/main-v3/pilot/socket";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const projectId = "project";
const target = { surfaceId: "research-os", entityId: "alpha" };
const route = { projectId, ...target };
const turn = {
  workerId: "worker", sequence: 22, entityId: "alpha", text: "Study alpha",
  reply: "Result", status: "completed", exitPending: false,
};
const thread = { route, messages: [turn], execution: "available", nextBefore: 20 };
const scope = { id: projectId, target };
const decision = {
  ...route, id: "decision", version: 3, gate: "chart", status: "approved", dueAt: null,
  requestedAt: 1000, options: [{ id: "yes", label: "Yes", result: "approved" }, { id: "no", label: "No", result: "rejected" }],
  evidence: [],
};
const event = {
  ...route, kind: "blocker", priority: 1, seq: 1, deliveryId: "delivery", count: 1, recordedAt: 1000,
  payload: { summary: "Needs evidence" },
};
const center = {
  projectId, cursor: 1, nextBefore: null, entries: [event], pending: [{ ...decision, status: "pending" }],
};
const unavailableReference = { available: false };
const resolveDecision = {
  type: "eventResolve", id: projectId, decisionId: decision.id, requestId: "answer", expectedVersion: 2, optionId: "yes",
} satisfies PilotInput;
const routine = { id: "schedule", kind: "recurring", task: "Reminder", status: "paused", cron: "0 9 * * *",
  at: null, timezone: "Asia/Taipei" };

async function fixture({ forwarded = false, supported = true } = {}) {
  const dir = mkdtempSync("/tmp/btl-surface-");
  cleanups.push(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "botling.sock");
  const calls: { url: string; method: string; body?: unknown }[] = [];
  let reply: unknown = thread;
  const server = createServer(async (req, res) => {
    const url = req.url ?? "";
    if (url === "/api/capabilities") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ desktopProtocol: 1, surfaceDesktop: supported, sshUnix: forwarded }));
    } else if (url.startsWith("/api/events")) {
      calls.push({ url, method: req.method ?? "" });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: ready\ndata: {}\n\n");
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({ url, method: req.method ?? "", body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    }
  });
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o600);
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const socket = new PilotSocket(path, 500, forwarded ? { available: () => true } : undefined);
  cleanups.push(() => socket.close());
  const status = await new Promise((resolve) => socket.subscribe(resolve));
  const main = { url: pilotPage + "#project=project&surface=research-os&entity=alpha" };
  const sender = { id: 1, mainFrame: main };
  const ipc = pilotIpc(1, {
    post: (_id, input) => socket.post(input), connect: () => {},
    inventory: { machines: [{ id: "local", label: "Local" }], defaultMachine: "local" },
  });
  return { calls, reply: (value: unknown) => { reply = value; }, status,
    post: (input: unknown) => ipc.post({ sender, senderFrame: main }, { input }), ipc, sender };
}

it("allows the owner deep link, isolates entity threads, and refuses malformed URLs and inputs", async () => {
  const { post, ipc, sender, calls, reply, status } = await fixture();
  expect(status).toEqual({ type: "ready", surfaces: true });
  expect(calls[0]).toEqual({ url: "/api/events?surfaces=1", method: "GET" });
  const read = { type: "surfaceThread", ...scope, before: 30 };
  await expect(post(read)).resolves.toEqual({ ok: true, value: thread });
  expect(calls.at(-1)).toMatchObject({
    url: "/api/bots/project/surfaces/research-os/thread?entity=alpha&before=30", method: "GET",
  });
  for (const bad of [
    { ...read, id: ".." }, { ...read, before: 0 }, { ...read, target: { ...target, entityId: "alpha&entity=beta" } },
    { ...read, target: { ...target, surfaceId: "research-os/../chat" } },
    { ...read, path: "/api/bots/other" },
  ]) await expect(post(bad)).resolves.toEqual({ ok: false, status: 400 });
  await expect(ipc.post({ sender, senderFrame: { url: sender.mainFrame.url } }, { input: read }))
    .resolves.toEqual({ ok: false, status: 403 });
  for (const url of [pilotPage + "?query#anything", pilotPage + "-other#anything"]) {
    const wrong = { url };
    await expect(ipc.post({ sender: { id: 1, mainFrame: wrong }, senderFrame: wrong }, { input: read }))
      .resolves.toEqual({ ok: false, status: 403 });
  }
  expect(calls).toHaveLength(2);
  for (const value of [
    { ...thread, route: { ...route, projectId: "other" } },
    { ...thread, route: { ...route, surfaceId: "botling.note" } },
    { ...thread, route: { ...route, entityId: "beta" } },
    { ...thread, messages: [{ ...turn, entityId: "beta" }] },
    { ...thread, messages: [{ ...turn, sequence: 30 }] },
    { ...thread, execution: "unverified" },
  ]) {
    reply(value);
    await expect(post(read)).resolves.toEqual({ ok: false, status: 502 });
  }
  reply({ id: "worker", status: "queued" });
  await expect(post({ type: "surfaceSend", ...scope, requestId: "request", text: "Study alpha" })).resolves.toMatchObject({ ok: true });
  expect(calls.at(-1)).toEqual({ url: "/api/bots/project/surfaces/research-os/thread", method: "POST",
    body: { requestId: "request", entityId: "alpha", text: "Study alpha" } });
});

it("validates link and action receipts and sends only versioned decision and Duel commands", async () => {
  const { post, reply, calls } = await fixture();
  const send = async (input: PilotInput, value: unknown, url: string, body: object | undefined) => {
    reply(value);
    await expect(post(input)).resolves.toMatchObject({ ok: true });
    expect(calls.at(-1)).toEqual({ url: "/api/bots/project" + url, method: body ? "POST" : "GET", body });
  };
  await send({ type: "surfaceOpen", ...scope }, route, "/surfaces/open", { target });
  reply({ ...route, entityId: "other" });
  await expect(post({ type: "surfaceOpen", ...scope })).resolves.toEqual({ ok: false, status: 502 });
  await send(resolveDecision, decision, "/event-center/decisions/decision/resolve",
    { requestId: "answer", expectedVersion: 2, optionId: "yes" });
  for (const mismatch of [{ version: 4 }, { id: "other" }, { projectId: "other" }, { status: "pending" }]) {
    reply({ ...decision, ...mismatch });
    await expect(post(resolveDecision), JSON.stringify(mismatch)).resolves.toEqual({ ok: false, status: 502 });
  }
  await expect(post({ type: "eventResolve", id: projectId, decisionId: "decision", optionId: "yes", requestId: "answer" }))
    .resolves.toEqual({ ok: false, status: 400 });
  const duel = { surfaceId: "design-duel-pilot", entityId: "duel" } as const;
  const data = { title: "Deck", brief: "Design the deck" };
  const create = {
    type: "duelCreate", id: projectId, requestId: "create", chatMessageId: 23, ...data,
  } satisfies PilotInput;
  const created = { target: duel, status: "created", entityVersion: 1, requestId: "create" };
  await send(create, created, "/surfaces/emit",
    { target: { surfaceId: duel.surfaceId }, kind: "create", requestId: "create", input: data,
      refs: [{ surfaceId: "chat", entityId: "23" }] });
  for (const mismatch of [{ requestId: "other" }, { target: { ...duel, surfaceId: "other" } }, { status: "queued" }]) {
    reply({ ...created, ...mismatch });
    await expect(post(create), JSON.stringify(mismatch)).resolves.toEqual({ ok: false, status: 502 });
  }
  const confirm = {
    type: "duelConfirm", id: projectId, target: duel, requestId: "confirm", expectedVersion: 1,
  } satisfies PilotInput;
  const queued = { target: duel, status: "queued", entityVersion: 2, requestId: "confirm" };
  await send(confirm, queued, "/surfaces/emit", { target: duel, kind: "confirm", requestId: "confirm", expectedVersion: 1 });
  for (const mismatch of [
    { requestId: "other" }, { target: { ...duel, surfaceId: "other" } }, { target: { ...duel, entityId: "other" } },
    { status: "created" },
  ]) {
    reply({ ...queued, ...mismatch });
    await expect(post(confirm), JSON.stringify(mismatch)).resolves.toEqual({ ok: false, status: 502 });
  }
  await expect(post({ type: "duelConfirm", id: projectId, target, requestId: "confirm", expectedVersion: 1 }))
    .resolves.toEqual({ ok: false, status: 400 });
  await send({ type: "eventCenter", id: projectId, before: 19 },
    { projectId, cursor: 24, nextBefore: null, pending: [], entries: [] }, "/event-center?before=19", undefined);
  await send({ type: "routines", id: projectId, before: "next" }, { routines: [routine], nextBefore: null },
    "/routines?before=next", undefined);
  const pause = { type: "routineControl", id: projectId, routineId: "schedule", operation: "pause" } satisfies PilotInput;
  await send(pause, routine, "/routines/control", { id: "schedule", operation: "pause" });
  reply({ ...routine, id: "other" });
  await expect(post(pause)).resolves.toEqual({ ok: false, status: 502 });
});

it("decodes surface views and event-center snapshots with unavailable references", async () => {
  const { post, reply } = await fixture();
  const view = {
    route, state: [], nextBefore: null,
    links: [{ seq: 1, entityId: target.entityId, refs: [unavailableReference] }],
  };
  reply(view);
  await expect(post({ type: "surfaceView", ...scope })).resolves.toEqual({ ok: true, value: view });

  const snapshot = {
    ...center,
    entries: [{ ...event, payload: { ...event.payload, evidence: [unavailableReference] } }],
    pending: [{ ...center.pending[0], evidence: [unavailableReference] }],
  };
  reply(snapshot);
  await expect(post({ type: "eventCenter", id: projectId })).resolves.toEqual({ ok: true, value: snapshot });
});

it("decodes a resolved decision with unavailable evidence", async () => {
  const { post, reply } = await fixture();
  const resolved = { ...decision, evidence: [unavailableReference] };
  reply(resolved);
  await expect(post(resolveDecision)).resolves.toEqual({ ok: true, value: resolved });
});

it.each([{ forwarded: true, supported: true, refused: 403 }, { forwarded: false, supported: false, refused: 404 }])
("keeps the classic ready stream when Surface Desktop cannot run ($refused)", async ({ forwarded, supported, refused }) => {
  const { post, calls, status } = await fixture({ forwarded, supported });
  expect(status).toEqual({ type: "ready" });
  await expect(post({ type: "surfaceView", ...scope })).resolves.toEqual({ ok: false, status: refused });
  expect(calls).toEqual([{ url: "/api/events", method: "GET" }]);
});

it("refuses cross-project and cross-surface data in catalog, view and event-center snapshots", async () => {
  const { post, reply } = await fixture();
  const catalog = [{ surfaceId: "research-os", title: "Research OS", granted: false, schemaVersion: 1 }];
  reply(catalog);
  const list = { type: "surfaceCatalog", id: projectId };
  await expect(post(list)).resolves.toMatchObject({ ok: true });
  reply([...catalog, ...catalog]);
  await expect(post(list)).resolves.toEqual({ ok: false, status: 502 });
  reply([{ ...catalog[0], view: { kind: "frame", slot: "tabs", pluginId: "other", revision: "rev",
    contribution: "tab", entry: "frame.html" } }]);
  await expect(post(list)).resolves.toEqual({ ok: false, status: 502 });
  reply([{ ...catalog[0], view: { kind: "chat" } }]);
  await expect(post(list)).resolves.toEqual({ ok: false, status: 502 });
  const view = { route, links: [], nextBefore: null, state: [{
    ...route, id: target.entityId, version: 1, stale: false, refs: [], observations: [],
    data: { kind: "workstream", title: "Test", outcome: "Result", status: "running", dependsOn: [],
      deliverableIds: ["chart"], owner: "owner", priority: "normal", source: "fixture", observedAt: 0, resources: [] },
  }] };
  const entity = view.state[0];
  reply(view);
  const read = { type: "surfaceView", ...scope };
  await expect(post(read)).resolves.toMatchObject({ ok: true });
  for (const mismatch of [{ projectId: "other" }, { surfaceId: "other" }, { entityId: "other" }]) {
    reply({ ...view, route: { ...route, ...mismatch } });
    await expect(post(read), JSON.stringify(mismatch)).resolves.toEqual({ ok: false, status: 502 });
  }
  for (const row of [
    { ...entity, id: "other" }, { ...entity, projectId: "other" }, { ...entity, surfaceId: "other" },
    { ...entity, data: {} },
  ]) {
    reply({ ...view, state: [row] });
    await expect(post(read)).resolves.toEqual({ ok: false, status: 502 });
  }
  const events = { type: "eventCenter", id: projectId };
  reply(center);
  await expect(post(events)).resolves.toMatchObject({ ok: true });
  reply({ ...center, projectId: "other" });
  await expect(post(events)).resolves.toEqual({ ok: false, status: 502 });
  reply({ ...center, entries: [{ ...event, projectId: "other" }] });
  await expect(post(events)).resolves.toEqual({ ok: false, status: 502 });
  reply({ ...center, pending: [{ ...center.pending[0], projectId: "other" }] });
  await expect(post(events)).resolves.toEqual({ ok: false, status: 502 });
});
