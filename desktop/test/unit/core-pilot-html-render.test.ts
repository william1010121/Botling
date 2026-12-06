// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { pilotSnapshot } from "../../src/contract/pilot";
import { surfaceThread } from "../../src/contract/pilot-surfaces";
import { pilotHtmlOrigin, pilotPage } from "../../src/contract/pilot-wire";
import { allowPilotFrameNavigation } from "../../src/main-v3/pilot/frame-assets";
import { allowPilotResource, pilotHtmlRequest, servePilotHtml } from "../../src/main-v3/pilot/html-render";
import { HtmlRenders } from "../../src/renderer/pilot/html-render";

const ref = { id: "a".repeat(64), title: "Experiment <chart>" };
const machineId = "lab";
const projectId = "alpha";
const url = `${pilotHtmlOrigin}/${machineId}/${projectId}/${ref.id}`;

it("decodes bounded attachment refs on Chat and Thread without accepting sender URLs", () => {
  const snapshot = {
    project: { id: projectId, name: "Alpha" }, nextBefore: null, halted: false,
    workers: [], approvals: [], permissions: { reply: true, approve: true },
  };
  const message = { id: 1, role: "coordinator", text: "Plot", htmlRenders: [ref] };
  const thread = { route: { projectId, surfaceId: "research-os" }, nextBefore: null, execution: "available" };
  const row = { workerId: "worker", status: "completed", exitPending: false,
    sequence: 1, text: "Plot", reply: "Chart", entityId: null, htmlRenders: [ref] };
  expect(pilotSnapshot.parse({ ...snapshot, messages: [message] }).messages[0].htmlRenders).toEqual([ref]);
  expect(surfaceThread.parse({ ...thread, messages: [row] }).messages[0].htmlRenders).toEqual([ref]);
  for (const invalid of [
    [{ ...ref, id: "%2e%2e" }], [{ ...ref, url: "https://example.invalid/" }],
    [{ ...ref, title: "" }], Array.from({ length: 9 }, () => ref),
  ]) {
    expect(pilotSnapshot.safeParse({ ...snapshot, messages: [{ ...message, htmlRenders: invalid }] }).success).toBe(false);
    expect(surfaceThread.safeParse({ ...thread, messages: [{ ...row, htmlRenders: invalid }] }).success).toBe(false);
  }
});

it("serves only canonical GETs with offline HTML response headers", async () => {
  const read = vi.fn(async () => ({ ok: true as const, bytes: Buffer.from("<svg></svg>") }));
  const lookup = vi.fn((id: string) => id === machineId ? { html: read } : undefined);
  for (const bad of [
    url.replace("/lab/", "/"), url.replace("/lab/", "/%6cab/"),
    url.replace("/lab/", "/lab%2f/"), url.replace("/lab/", `/${"a".repeat(65)}/`),
    url.replace("/alpha/", "/%61lpha/"), url.replace("://visuals", "://other"), url + "#fragment",
    url + "?preview=1", url + "/extra", url.replace(ref.id, "constructor"),
  ]) {
    expect(pilotHtmlRequest(bad)).toBeUndefined();
    expect((await servePilotHtml(new Request(bad), lookup)).status).toBe(404);
  }
  expect((await servePilotHtml(new Request(url, { method: "POST" }), lookup)).status).toBe(404);
  expect(lookup).not.toHaveBeenCalled();
  const result = await servePilotHtml(new Request(url), lookup);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(machineId);
  expect(read).toHaveBeenCalledExactlyOnceWith(`/api/bots/${projectId}/html-renders/${ref.id}`);
  expect(await result.text()).toBe("<svg></svg>");
  expect(result.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(result.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(result.headers.get("Content-Security-Policy")?.split("; ")).toEqual([
    "sandbox allow-scripts", "default-src 'none'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
    "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data:", "frame-ancestors botling-pilot://desktop",
  ]);
  expect((await servePilotHtml(new Request(url))).status).toBe(503);
  expect((await servePilotHtml(new Request(url.replace("/lab/", "/unknown/")), lookup)).status).toBe(503);
  expect(lookup).toHaveBeenLastCalledWith("unknown");
  expect(read).toHaveBeenCalledTimes(1);
  expect((await servePilotHtml(new Request(url), () => ({ html: async () => ({ ok: false, status: 404 }) }))).status).toBe(404);
});

it("keeps Pilot resources on local schemes", () => {
  for (const local of [pilotPage, url, "botling-pilot-frame://assets/demo", "data:image/png;base64,AA=="]) {
    expect(allowPilotResource(local), local).toBe(true);
  }
  for (const external of ["http:", "https:", "ws:", "wss:", "file:", "ftp:"]) {
    expect(allowPilotResource(external + "//localhost/example"), external).toBe(false);
  }
});

it("allows the trusted parent to mount a visual and rejects frame-initiated navigation", () => {
  const main = { url: pilotPage, parent: null };
  const frame = { url: "about:blank", parent: main };
  const mount = { isMainFrame: false, frame, url, initiator: main };
  expect(allowPilotFrameNavigation(main, mount)).toBe(true);
  for (const denied of [
    { ...mount, isMainFrame: true }, { ...mount, initiator: frame },
    { ...mount, frame: { url, parent: frame } }, { ...mount, frame: { url, parent: main }, initiator: null },
    { ...mount, url: "https://example.invalid/" },
  ]) expect(allowPilotFrameNavigation(main, denied)).toBe(false);
});

it("mounts a sandboxed iframe and resizes only from that opaque frame", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(HtmlRenders, { machineId, projectId, renders: [ref] })));
    const frame = host.querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe(url);
    expect(frame.title).toBe(ref.title);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");

    const resize = (source: Window | null, origin: string, height: unknown) => act(async () => {
      window.dispatchEvent(new MessageEvent("message", { source, origin, data: { type: "botling-html-height", height } }));
    });
    await resize(window, "null", 800);
    await resize(frame.contentWindow, pilotHtmlOrigin, 800);
    await resize(frame.contentWindow, "null", "800");
    expect(frame.style.height).toBe("160px");
    expect(frame.contentWindow).not.toBeNull();
    await resize(frame.contentWindow, "null", 300);
    expect(frame.style.height).toBe("300px");
    await resize(frame.contentWindow, "null", 42);
    expect(frame.style.height).toBe("42px");
    await resize(frame.contentWindow, "null", 80_000);
    expect(frame.style.height).toBe("4096px");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
