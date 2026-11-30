import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Worker, WorkerOptions } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { CHAT_DIAGRAM_CHANNEL, MAX_DIAGRAM_BYTES, isChatDiagram, isDiagramSource } from "../../src/contract/chat-diagram";
import { createChatDiagramRenderer, registerChatDiagramIpc } from "../../src/main/chat-diagram";
import { chatDiagramPreload } from "../../src/preload/chat-diagram";
import { desktop, tempDir } from "../helpers";

const { workers } = vi.hoisted(() => ({ workers: [] as Array<{ worker: Worker; options: WorkerOptions }> }));
vi.mock("node:worker_threads", async importOriginal => {
  const original = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...original,
    Worker: class extends original.Worker {
      constructor(filename: string | URL, options: WorkerOptions) {
        super(filename, options);
        workers.push({ worker: this, options });
      }
    },
  };
});

const picture = { svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', ariaLabel: "Diagram" };
let fixtureDir: string | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(workers.splice(0).map(({ worker }) => worker.terminate()));
  if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  fixtureDir = undefined;
});

function fakeRenderer() {
  fixtureDir = tempDir("chat-diagram-worker");
  const report = join(fixtureDir, "botling.report");
  mkdirSync(report);
  writeFileSync(join(report, "build-report.cjs"), `
    const { parentPort, workerData } = require("node:worker_threads");
    if (workerData === "hold") parentPort.on("message", () => {});
    else parentPort.postMessage(workerData === "valid" ? ${JSON.stringify(picture)} : { invalid: true });
  `);
  return createChatDiagramRenderer(fixtureDir);
}

it("registers the IPC handler and renders only for the registered shell main frame", async () => {
  const shellUrl = "app://botling/index.html";
  const register = vi.fn<Parameters<typeof registerChatDiagramIpc>[0]["handle"]>();
  const render = vi.fn().mockResolvedValue(picture);
  registerChatDiagramIpc({ handle: register }, new Set([1]), shellUrl, render);
  expect(register).toHaveBeenCalledOnce();
  const [channel, handler] = register.mock.calls[0]!;
  expect(channel).toBe(CHAT_DIAGRAM_CHANNEL);
  const mainFrame = { url: shellUrl };
  const sender = { id: 1, mainFrame };
  const wrongPage = { url: "app://botling/other.html" };
  for (const event of [
    { sender, senderFrame: null },
    { sender, senderFrame: { url: shellUrl } },
    { sender: { ...sender, id: 2 }, senderFrame: mainFrame },
    { sender: { ...sender, mainFrame: wrongPage }, senderFrame: wrongPage },
  ]) {
    await expect((async () => handler(event, "valid"))()).resolves.toBeNull();
  }
  expect(render).not.toHaveBeenCalled();
  expect(await handler({ sender, senderFrame: mainFrame }, "valid")).toEqual(picture);
  expect(render).toHaveBeenCalledExactlyOnceWith("valid");
});

it("exposes the preload call only in the main frame and invokes IPC only for valid sources", async () => {
  const invoke = vi.fn().mockResolvedValue(picture);
  expect(chatDiagramPreload(false, invoke)).not.toHaveProperty("renderChatDiagram");
  const preload = chatDiagramPreload(true, invoke);
  expect(preload.renderChatDiagram).toBeTypeOf("function");
  for (const source of [null, "", "圖".repeat(MAX_DIAGRAM_BYTES / 2)]) {
    expect(await preload.renderChatDiagram!(source)).toBeNull();
  }
  expect(invoke).not.toHaveBeenCalled();
  expect(await preload.renderChatDiagram!("valid")).toEqual(picture);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(CHAT_DIAGRAM_CHANNEL, "valid");
});

it("measures real UTF-8 bytes at the source and SVG boundary", () => {
  const byteLimit = 1024 * 1024;
  const boundedAscii = picture.svg.padEnd(byteLimit);
  const boundedCjk = picture.svg + "界".repeat(Math.floor((byteLimit - picture.svg.length) / 3));
  expect(isDiagramSource("")).toBe(false);
  expect(isChatDiagram({ ...picture, svg: boundedAscii })).toBe(true);
  expect(isChatDiagram({ ...picture, svg: boundedAscii + " " })).toBe(false);
  expect(isChatDiagram({ ...picture, svg: boundedCjk })).toBe(true);
  expect(isChatDiagram({ ...picture, svg: boundedCjk + "界" })).toBe(false);
  expect(isChatDiagram({ ...picture, svg: "not an SVG" })).toBe(false);
});

it("isolates worker launch, refuses invalid input and output, and terminates after a reply", async () => {
  const render = fakeRenderer();
  expect(await render({ input: "not a string" })).toBeNull();
  expect(workers).toHaveLength(0);
  const valid = render("valid");
  expect(workers[0]?.options).toMatchObject({
    workerData: "valid",
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
  });
  expect(workers[0]?.options.env).toEqual({});
  const terminate = vi.spyOn(workers[0]!.worker, "terminate");
  expect(await valid).toEqual(picture);
  expect(terminate).toHaveBeenCalledOnce();
  expect(await render("malformed result")).toBeNull();
});

it("caps concurrent workers at two and terminates pending workers at five seconds", async () => {
  vi.useFakeTimers();
  const render = fakeRenderer();
  const jobs = [render("hold"), render("hold")];
  const terminations = workers.map(({ worker }) => vi.spyOn(worker, "terminate"));
  const third = render("hold");
  expect(workers).toHaveLength(2);
  expect(await third).toBeNull();
  await vi.advanceTimersByTimeAsync(4_999);
  for (const terminate of terminations) expect(terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  for (const terminate of terminations) expect(terminate).toHaveBeenCalledOnce();
  expect(await Promise.all(jobs)).toEqual([null, null]);
  expect(await render("valid")).toEqual(picture);
});

it("the shipped worker explicitly posts null on a render failure", async () => {
  const { Worker } = await import("node:worker_threads");
  const worker = new Worker(join(desktop, "out/builtin-plugins/botling.report/build-report.cjs"), { workerData: "{}" });
  const received = await new Promise<unknown>((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => resolve(undefined));
  });
  expect(received).toBeNull();
});
