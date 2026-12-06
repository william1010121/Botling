import { expect, it, vi } from "vitest";
import { pilotInput } from "../../src/contract/pilot";
import { pilotFrameOrigin, pilotOrigin } from "../../src/contract/pilot-wire";
import { servePilotAttachment } from "../../src/main-v3/pilot/attachments";
import { allowPilotFrameNavigation, pilotAssetRequest, servePilotAsset } from "../../src/main-v3/pilot/frame-assets";
import { connectPilotFrame, type FrameScope, type PendingCall } from "../../src/renderer/pilot/frame-channel";
import { deferred } from "../kernel-driver";

const scope: FrameScope = {
  type: "frameCall", projectId: "demo", pluginId: "pilot-sample", revision: "1.0.0+sha.fixture",
  slot: "chatCards", contribution: "pilot-sample.card", instance: "card",
};
const base = `${pilotFrameOrigin}/local/${scope.pluginId}/${scope.revision}/`;

it("only forwards canonical, typed asset reads and sends revision-qualified CSP", async () => {
  const read = vi.fn(async () => ({ ok: true as const, bytes: Buffer.from("<p>example</p>") }));
  for (const url of [
    base + "../frame.html", base + "%2e%2e/frame.html", base + "frame.html?q=hidden",
    base + "frame.html#x", base + "guide.md", base + "code.ts", base.replace("assets", "other") + "frame.html",
  ]) expect(pilotAssetRequest(url), url).toBeUndefined();

  expect((await servePilotAsset(new Request(base + "frame.html", { method: "POST" }), () => ({ asset: read }))).status).toBe(404);
  expect(read).not.toHaveBeenCalled();
  const res = await servePilotAsset(new Request(base + "frame.html"), () => ({ asset: read }));
  expect(read).toHaveBeenCalledWith("/api/plugins/pilot-sample/revisions/1.0.0+sha.fixture/assets/frame.html", "text/html");
  expect(await res.text()).toBe("<p>example</p>");
  expect(res.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
  expect(res.headers.get("Content-Security-Policy")).toContain(`script-src ${base}`);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect((await servePilotAsset(new Request(base + "frame.html"))).status).toBe(503);
});

const attachmentBase = pilotOrigin + "/attachments/local/";
const attachmentUrl = attachmentBase + "demo/42/0";

it("only forwards GET requests with canonical pilot attachment IDs", async () => {
  const read = vi.fn(async () => ({ ok: true as const, bytes: Buffer.from("attachment bytes") }));
  const socket = { attachment: read };
  expect((await servePilotAttachment(new Request(attachmentUrl, { method: "POST" }), () => socket)).status).toBe(404);
  for (const url of [
    attachmentUrl.replace("://desktop", "://other"), attachmentBase + "bad%2Fproject/42/0",
    attachmentBase + "x".repeat(65) + "/42/0", attachmentBase + "demo/0/0", attachmentBase + "demo/042/0",
    attachmentBase + "demo/42/01", attachmentBase + "demo/42/-1", attachmentBase + "demo/42",
    attachmentBase + "demo/9007199254740992/0", attachmentBase + "demo/42/9007199254740992",
    attachmentUrl + "/extra", attachmentUrl + "?download=1", attachmentUrl + "#fragment",
  ]) {
    expect((await servePilotAttachment(new Request(url), () => socket)).status, url).toBe(404);
  }
  expect(read).not.toHaveBeenCalled();
});

it("serves pilot attachment bytes with isolated download headers", async () => {
  const bytes = Buffer.from([0, 0xff, 0x42]);
  const read = vi.fn(async () => ({ ok: true as const, bytes }));
  const res = await servePilotAttachment(new Request(attachmentUrl), () => ({ attachment: read }));
  expect(read).toHaveBeenCalledExactlyOnceWith("demo", "42", "0");
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
  expect(res.headers.get("Content-Disposition")).toBe("attachment");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
});

it("returns 503 without a pilot attachment socket", async () => {
  expect((await servePilotAttachment(new Request(attachmentUrl))).status).toBe(503);
});

it.each([404, 502])("passes through pilot attachment upstream status %s", async (status) => {
  const read = vi.fn(async () => ({ ok: false as const, status }));
  const res = await servePilotAttachment(new Request(attachmentUrl), () => ({ attachment: read }));
  expect(read).toHaveBeenCalledExactlyOnceWith("demo", "42", "0");
  expect(res.status).toBe(status);
  expect(await res.text()).toBe("");
});

it("allows declared pilot frame mounts and refuses frame-driven document navigation", () => {
  const main = { url: "botling-pilot://desktop/index.html", parent: null };
  const frame = { url: "about:blank", parent: main };
  const mount = { url: base + "frame.html", frame, initiator: main, isMainFrame: false };
  expect(allowPilotFrameNavigation(main, mount)).toBe(true);
  expect(allowPilotFrameNavigation(main, { ...mount, initiator: null })).toBe(true);
  for (const denied of [
    { ...mount, isMainFrame: true },
    { ...mount, initiator: frame },
    { ...mount, url: base + "frame.js" },
    { ...mount, url: "https://example.org/" },
    { ...mount, frame: { url: "", parent: frame } },
    { ...mount, frame: { ...frame, url: base + "frame.html" }, initiator: null },
  ]) expect(allowPilotFrameNavigation(main, denied)).toBe(false);
});

it("validates frame route DTOs without fields for destinations or headers", () => {
  const call = { ...scope, params: null, command: "pilot-sample.inspect" };
  expect(pilotInput.safeParse(call).success).toBe(true);
  for (const bad of [
    { ...call, projectId: "../demo" }, { ...call, pluginId: "x/y" }, { ...call, revision: "..%2fabc" },
    { ...call, command: "__proto__.html?a=b" }, { ...call, url: "http://localhost" }, { ...call, headers: {} },
    { ...call, socketPath: "/tmp/socket" }, { type: "cancel", id: "demo", messageId: 0 },
  ]) expect(pilotInput.safeParse(bad).success).toBe(false);
});

function frame(propose: (request: PendingCall) => void) {
  const peer = deferred<{ nonce: string; port: MessagePort }>();
  const target = {
    postMessage(message: { ccb: string; nonce: string }, origin: string, [port]: MessagePort[]) {
      expect(message.ccb).toBe("pilot-connect");
      expect(origin).toBe("*");
      peer.resolve({ nonce: message.nonce, port });
    },
  } as unknown as Window;
  const connection = connectPilotFrame(target, scope, ["pilot-sample.inspect"], { text: "saved" }, propose);
  return { connection, peer: peer.promise };
}

function next(port: MessagePort) {
  return new Promise<unknown>((resolve) => {
    port.onmessage = ({ data }) => resolve(data);
  });
}

it("binds frame calls to the mounted scope and waits for the host reply", async () => {
  const proposal = deferred<PendingCall>();
  const { connection, peer } = frame((request) => proposal.resolve(request));
  const { port, nonce } = await peer;
  try {
    const ready = next(port);
    port.postMessage(nonce);
    await expect(ready).resolves.toEqual({ ccb: "event", name: "ready", data: { text: "saved" } });
    port.postMessage({ ccb: "call", id: 5, method: "pilot-sample.inspect", params: { projectId: "forged" } });
    await expect(proposal.promise).resolves.toEqual({
      id: 5, call: { ...scope, command: "pilot-sample.inspect", params: { projectId: "forged" } },
    });
    const reply = next(port);
    connection.reply(6, { ok: true, value: "wrong id" });
    connection.reply(5, { ok: false, status: 403 });
    await expect(reply).resolves.toEqual({ ccb: "reply", id: 5, ok: false, value: 403 });
  } finally {
    port.close();
    connection.close();
  }
});

it.each([
  ["report.build", null, 403],
  ["pilot-sample.inspect", "字".repeat(21_000), 413],
])("refuses ungranted or oversized frame call %s", async (method, params, status) => {
  const propose = vi.fn();
  const { connection, peer } = frame(propose);
  const { port, nonce } = await peer;
  try {
    const ready = next(port);
    port.postMessage(nonce);
    await ready;
    const reply = next(port);
    port.postMessage({ ccb: "call", id: 5, method, params });
    await expect(reply).resolves.toEqual({ ccb: "reply", id: 5, ok: false, value: status });
    expect(propose).not.toHaveBeenCalled();
  } finally {
    port.close();
    connection.close();
  }
});

it("closes the port on a nonce mismatch", async () => {
  const propose = vi.fn();
  const { connection, peer } = frame(propose);
  const { port, nonce } = await peer;
  try {
    const closed = new Promise<void>((resolve) => port.addEventListener("close", () => resolve(), { once: true }));
    port.postMessage(nonce + "wrong");
    port.postMessage({ ccb: "call", id: 1, method: "pilot-sample.inspect", params: null });
    await closed;
    expect(propose).not.toHaveBeenCalled();
  } finally {
    port.close();
    connection.close();
  }
});
