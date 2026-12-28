// A picture too large for the model (or in a type it cannot view) is never left out in silence: the engine is handed
// the small copy the window made, or the chat says the bot could not view it. The original stays attached as it is.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir, until } from "../helpers";
import { CoreHarness, MAIN } from "../core-harness";
import { PICTURE_SOURCE_BYTES } from "../../src/contract/clipboard-image";
import { MODEL_PICTURE_BYTES, modelPicture, modelPictureCopy, readPicture, writeModelPicture } from "../../src/core/model-picture";
import { OLD_SERVICE_PICTURE, oldServicePictureWarning, picturePreparer, pictureTools, prepareModelPictures, windowPictures } from "../../src/main/model-picture";

/** The hidden page and its partition's protocol. A page loads only when a test says so (`run`, what its script does). */
const electron = vi.hoisted(() => ({
  windows: [] as { destroyed: boolean; partition: string; loaded: string; scripts: string[] }[],
  run: null as null | ((call: string) => Promise<unknown>),
  handlers: new Map<string, (request: { url: string }) => Response>(),
  handled: 0,
  focused: null as object | null,
  boxes: [] as unknown[][],
}));
vi.mock("electron", () => ({
  BrowserWindow: class {
    static getFocusedWindow() { return electron.focused; }
    destroyed = false; partition: string; loaded = ""; scripts: string[] = [];
    constructor(options: { webPreferences: { partition: string } }) { this.partition = options.webPreferences.partition; electron.windows.push(this); }
    loadURL(url: string) { this.loaded = url; return electron.run ? Promise.resolve() : new Promise(() => {}); }
    webContents = { executeJavaScript: (code: string) => { this.scripts.push(code); return this.scripts.length === 1 ? Promise.resolve() : electron.run!(code); } };
    destroy() { this.destroyed = true; }
  },
  session: {
    fromPartition: (partition: string) => ({ protocol: {
      isProtocolHandled: () => electron.handlers.has(partition),
      handle: (_scheme: string, handler: (request: { url: string }) => Response) => { electron.handled++; electron.handlers.set(partition, handler); },
    } }),
  },
  nativeImage: {},
  dialog: { showMessageBox: async (...args: unknown[]) => { electron.boxes.push(args); } },
}));
vi.mock("../../web-remote/src/shrink", () => ({ shrink: async (blob: Blob) => blob }));

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKY52fTcuYAAAAAElFTkSuQmCC", "base64");
/** Over the model's limit (the engines here are fakes: only the size and the name matter). */
const large = (seed = 1) => Buffer.concat([PNG, Buffer.alloc(4_600_000, seed)]);

const harnesses: CoreHarness[] = [];
function core(dir: string, engine?: "codex") {
  if (engine) { mkdirSync(join(dir, "main"), { recursive: true }); writeFileSync(join(dir, "main", "bot.json"), JSON.stringify({ engine })); }
  const harness = new CoreHarness(dir, { FAKE_CLAUDE_INPUT: join(dir, "claude-input.log"), FAKE_CODEX_INPUT: join(dir, "codex-input.log"), BOTLING_ROUTINE_TICK_MS: "0", BOTLING_COMPONENT_SCAN_MS: "0" });
  harnesses.push(harness);
  return harness;
}
afterEach(async () => {
  for (const harness of harnesses.splice(0)) if (harness.child.exitCode === null && harness.child.signalCode === null) await harness.kill("SIGKILL");
});
const logged = (file: string): any[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const copyFor = (dir: string, original: Buffer) => {
  mkdirSync(join(dir, "model-pictures"), { recursive: true });
  const path = join(dir, "model-pictures", `${createHash("sha256").update(original).digest("hex")}.jpg`);
  writeFileSync(path, "small");
  return path;
};
async function send(c: CoreHarness, paths: string[]) {
  await c.call({ type: "files.add", botId: MAIN, paths });
  const { turnId } = await c.call({ type: "chat.send", botId: MAIN, text: "see" });
  await until(() => c.of("turn.finished").find((e) => (e.event as any).turnId === turnId));
  return (await c.chat()).messages;
}
const notices = (messages: { role: string; text: string }[]) => messages.filter((line) => line.role === "notice" && line.text.includes("could not view")).map((line) => line.text);

describe("the picture the model is handed", () => {
  it("claude gets the small copy of a large picture, a small one as it is, and the text names the original", async () => {
    const dir = tempDir("model-picture");
    const outside = tempDir("model-picture-outside");
    writeFileSync(join(outside, "big.png"), large());
    writeFileSync(join(outside, "shot.png"), PNG);
    copyFor(dir, large());
    const messages = await send(core(dir), [join(outside, "big.png"), join(outside, "shot.png")]);
    const input = logged(join(dir, "claude-input.log")).at(-1);
    expect(input.images).toEqual(["image/jpeg", "image/png"]);
    expect(input.text).toContain(`- ${join(outside, "big.png")}`);
    expect(readFileSync(join(outside, "big.png")).equals(large())).toBe(true);
    expect(notices(messages)).toEqual([]);
  });

  it("with no copy the chat says which pictures the bot could not view", async () => {
    const dir = tempDir("model-picture-none");
    const outside = tempDir("model-picture-outside");
    writeFileSync(join(outside, "big.png"), large());
    // A control character in a name never reaches the chat's line as one.
    writeFileSync(join(outside, "pho\u0001to.heic"), "heic");
    const messages = await send(core(dir), [join(outside, "big.png"), join(outside, "pho\u0001to.heic")]);
    expect(logged(join(dir, "claude-input.log")).at(-1).images).toBeUndefined();
    expect(notices(messages)).toHaveLength(1);
    expect(notices(messages)[0]).toContain("big.png, pho to.heic");
  });

  it("codex takes any picture by its path, and the copy when there is one", async () => {
    const dir = tempDir("model-picture-codex");
    const outside = tempDir("model-picture-outside");
    writeFileSync(join(outside, "big.png"), large());
    writeFileSync(join(outside, "other.png"), large(2));
    const copy = copyFor(dir, large(2));
    const messages = await send(core(dir, "codex"), [join(outside, "big.png"), join(outside, "other.png")]);
    expect(logged(join(dir, "codex-input.log")).filter((line) => line.kind === "images").map((line) => line.text))
      .toEqual([[join(outside, "big.png"), copy].join("\n")]);
    expect(notices(messages)).toEqual([]);
  });
});

describe("the copy the window makes as a picture is added", () => {
  const tools = () => ({
    shrink: vi.fn(async (_data: Buffer, type: string) => {
      if (!type) throw new Error("unreadable");
      return { mime: "image/jpeg" as const, data: Buffer.from("small") };
    }),
    // The fake's pictures say their longest side in their name's stead: a "tall" one has this byte.
    side: (data: Buffer) => (data.at(-1) === 9 ? 9_000 : 100),
  });

  it("for a large picture, a very long one and a type the model cannot view; the rest go as they are", async () => {
    const dir = tempDir("model-prepare");
    const folder = join(dir, "model-pictures");
    const files = { big: large(), tall: Buffer.concat([PNG, Buffer.from([9])]), small: PNG, bmp: Buffer.from("bmp"), heic: Buffer.from("heic"), notes: large(3) };
    const path = (name: keyof typeof files) => join(dir, `${name}.${name === "bmp" || name === "heic" ? name : name === "notes" ? "txt" : "png"}`);
    for (const name of Object.keys(files) as (keyof typeof files)[]) writeFileSync(path(name), files[name]);
    const made = tools(), notes: string[] = [];
    const all = [path("big"), path("tall"), path("small"), path("bmp"), path("heic"), path("notes"), join(dir, "gone.png")];
    await prepareModelPictures(all, folder, made, (line) => notes.push(line));
    expect(made.shrink.mock.calls.map(([data, type]) => [data.length, type])).toEqual([
      [files.big.length, "image/png"], [files.tall.length, "image/png"], [files.bmp.length, "image/bmp"], [files.heic.length, ""],
    ]);
    // What could not be read or decoded is noted, and the others are still made.
    expect(notes).toHaveLength(2);
    for (const name of ["big", "tall", "bmp"] as const) expect(modelPicture(path(name), folder, false), name).toMatch(/model-pictures\/[0-9a-f]{64}\.jpg$/);
    expect(modelPicture(path("small"), folder, false)).toBe(path("small"));
    expect(modelPicture(path("heic"), folder, false)).toBeNull();
    expect(readFileSync(path("big")).equals(files.big)).toBe(true);
    made.shrink.mockClear();
    await prepareModelPictures([path("big"), path("tall")], folder, made, () => {});
    expect(made.shrink).not.toHaveBeenCalled();
  });
});

const file = (dir: string, name: string, data: Buffer | string) => { const path = join(dir, name); writeFileSync(path, data); return path; };
const fakeTools = (shrink = async (_data: Buffer, _type: string) => ({ mime: "image/jpeg" as const, data: Buffer.from("small") })) =>
  ({ shrink: vi.fn(shrink), side: () => 100 });

describe("the limits of what is read", () => {
  it("3,750,000 bytes go as they are; one more needs a copy", async () => {
    const dir = tempDir("model-edge");
    const at = file(dir, "at.png", Buffer.alloc(MODEL_PICTURE_BYTES, 1));
    const over = file(dir, "over.png", Buffer.alloc(MODEL_PICTURE_BYTES + 1, 1));
    expect(modelPicture(at, undefined, false)).toBe(at);
    expect(modelPicture(over, undefined, false)).toBeNull();
    const tools = fakeTools();
    await prepareModelPictures([at, over], join(dir, "model-pictures"), tools, () => {});
    expect(tools.shrink.mock.calls.map(([data]) => data.length)).toEqual([MODEL_PICTURE_BYTES + 1]);
  });

  it("a source over 200 MB is not read, when added or when sent", () => {
    const dir = tempDir("model-huge");
    const huge = file(dir, "huge.png", "");
    truncateSync(huge, PICTURE_SOURCE_BYTES + 1); // sparse: no disk
    expect(readPicture(huge)).toBeNull();
    // Even a copy of those very bytes is not looked for.
    const folder = join(dir, "model-pictures");
    writeModelPicture(folder, Buffer.alloc(PICTURE_SOURCE_BYTES + 1), { mime: "image/jpeg", data: Buffer.from("small") });
    expect(modelPicture(huge, folder, false)).toBeNull();
  });

  it("a folder or a FIFO is no picture", () => {
    const dir = tempDir("model-odd");
    const folder = join(dir, "folder.png"), fifo = join(dir, "fifo.png");
    mkdirSync(folder);
    execFileSync("mkfifo", [fifo]);
    for (const path of [folder, fifo]) {
      expect(readPicture(path), path).toBeNull();
      expect(modelPicture(path, undefined, true), path).toBeNull();
    }
  });

  it("a copy is the user's alone to read", () => {
    const folder = join(tempDir("model-mode"), "model-pictures");
    const copy = writeModelPicture(folder, Buffer.from("original"), { mime: "image/png", data: Buffer.from("small") });
    expect(statSync(copy).mode & 0o777).toBe(0o600);
  });

  it("copies nobody asked for in 30 days go; one added or sent again stays", async () => {
    const dir = tempDir("model-old");
    const folder = join(dir, "model-pictures");
    const originals = { unused: Buffer.alloc(MODEL_PICTURE_BYTES + 1, 2), added: Buffer.alloc(MODEL_PICTURE_BYTES + 1, 3), sent: Buffer.from("sent"), recent: Buffer.from("recent") };
    const copies = Object.fromEntries(Object.entries(originals).map(([name, data]) => [name, writeModelPicture(folder, data, { mime: "image/jpeg", data: Buffer.from("small") })]));
    const daysAgo = (path: string, days: number) => { const then = new Date(Date.now() - days * 86_400_000); utimesSync(path, then, then); };
    for (const [name, copy] of Object.entries(copies)) daysAgo(copy, name === "recent" ? 29 : 31);
    expect(modelPictureCopy(originals.sent, folder)).toBe(copies.sent); // as delivery asks for it
    await prepareModelPictures([file(dir, "added.png", originals.added)], folder, fakeTools(), () => {});
    expect(Object.entries(copies).filter(([, copy]) => existsSync(copy)).map(([name]) => name)).toEqual(["added", "sent", "recent"]);
  });
});

describe("the window's preparing", () => {
  it("one picture after another, in the order they were asked", async () => {
    const dir = tempDir("model-order");
    let open = 0, most = 0;
    const tools = fakeTools(async (data) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, data[0] === 4 ? 40 : 1)); // the first takes longest
      open--;
      return { mime: "image/jpeg" as const, data: Buffer.from("small") };
    });
    const needed = vi.fn();
    const prepare = picturePreparer(join(dir, "model-pictures"), tools, () => {}, needed);
    const done: string[] = [];
    const paths = [file(dir, "first.png", Buffer.alloc(MODEL_PICTURE_BYTES + 1, 4)), file(dir, "second.png", Buffer.alloc(MODEL_PICTURE_BYTES + 1, 5)), file(dir, "small.png", PNG)];
    await Promise.all(paths.map((path, index) => prepare([path]).then(() => done.push(["first", "second", "small"][index]!))));
    expect(done).toEqual(["first", "second", "small"]);
    expect(most).toBe(1);
    // The small one needs no copy, so nobody is told.
    expect(needed).toHaveBeenCalledTimes(2);
  });

  it("on an older botlingd it says so in the app's language, one box at a time", async () => {
    let views: Record<string, unknown> | null = null, language: "en" | "zh-Hant" = "en", close = () => {};
    const show = vi.fn((_words: { message: string; detail: string }) => new Promise<void>((resolve) => { close = resolve; }));
    const warn = oldServicePictureWarning(() => views, () => language, show);
    warn(); // no server attached: not known to be old
    views = { modelPictures: 1 };
    warn();
    expect(show).not.toHaveBeenCalled();
    views = { clipboardFiles: 1 };
    warn();
    warn();
    expect(show.mock.calls).toEqual([[OLD_SERVICE_PICTURE.en]]);
    close();
    await new Promise((resolve) => setImmediate(resolve));
    language = "zh-Hant";
    warn();
    expect(show).toHaveBeenLastCalledWith(OLD_SERVICE_PICTURE["zh-Hant"]);
  });

  it("main's preparing keeps the copies in the server's data folder, and warns by the server attached at each call", async () => {
    const dir = tempDir("model-window"), serverDir = tempDir("model-window-server");
    const core: { paths: { serverDir: string }; views: Record<string, unknown> | null } = { paths: { serverDir }, views: { modelPictures: 1 } };
    let language: "en" | "zh-Hant" = "en";
    const big = large(7), path = file(dir, "big.png", big), notes: string[] = [];
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    electron.run = async () => ({ mime: "image/jpeg", base64: Buffer.from("small").toString("base64") });
    try {
      const prepare = windowPictures(file(dir, "page.js", "/* page */"), core, (line) => notes.push(line), () => language);
      await prepare([path]);
      expect(notes).toEqual([]);
      const copy = modelPictureCopy(big, join(serverDir, "model-pictures"));
      expect(copy && readFileSync(copy, "utf8")).toBe("small");
      expect(electron.boxes).toEqual([]);
      core.views = {}; // the window is on an older server now
      await prepare([path]);
      await settled();
      expect(electron.boxes).toEqual([[{ type: "warning", buttons: ["OK"], ...OLD_SERVICE_PICTURE.en }]]);
      language = "zh-Hant";
      electron.focused = { id: 1 };
      await prepare([path]);
      await settled();
      expect(electron.boxes[1]).toEqual([electron.focused, { type: "warning", buttons: ["OK"], ...OLD_SERVICE_PICTURE["zh-Hant"] }]);
      core.views = { modelPictures: 1 }; // and it was replaced
      await prepare([path]);
      expect(electron.boxes).toHaveLength(2);
    } finally { electron.run = null; electron.focused = null; electron.boxes = []; }
  });

  it("a picture that takes over 20 s is given up, and its page closed", async () => {
    vi.useFakeTimers();
    try {
      const failed = expect(pictureTools("unused").shrink(PNG, "image/png")).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(20_000);
      await failed;
      expect(electron.windows.at(-1)!.destroyed).toBe(true);
      expect(electron.handlers.get("model-picture")!({ url: "botling-picture://shrink/picture" }).status).toBe(404);
    } finally { vi.useRealTimers(); }
  });

  it("the hidden page fetches the picture under way from its own partition; the bytes are in no script", async () => {
    const script = file(tempDir("model-page"), "page.js", "/* page */");
    electron.handlers.clear(); // the app has one of these; the test above made another
    electron.handled = 0;
    const tools = pictureTools(script);
    const ask = (path: string) => electron.handlers.get("model-picture")!({ url: `botling-picture://shrink/${path}` });
    const picture = Buffer.from(Array.from({ length: 70_000 }, (_, index) => index % 256));
    let fetched: Buffer | undefined, other = 0;
    electron.run = async () => {
      fetched = Buffer.from(await ask("picture").arrayBuffer());
      other = ask("else").status;
      return { mime: "image/jpeg", base64: Buffer.from("small").toString("base64") };
    };
    try {
      expect(await tools.shrink(picture, "image/png")).toEqual({ mime: "image/jpeg", data: Buffer.from("small") });
      expect(await tools.shrink(picture, "image/png")).toBeTruthy(); // the handler is set once
    } finally { electron.run = null; }
    expect(electron.handled).toBe(1);
    expect(fetched?.equals(picture)).toBe(true);
    expect(other).toBe(404);
    const window = electron.windows.at(-1)!;
    expect([window.partition, window.loaded, window.scripts]).toEqual(["model-picture", "botling-picture://shrink/", ["/* page */", '__botlingShrinkPicture("image/png")']]);
    expect(ask("").headers.get("Content-Type")).toBe("text/html");
    // Nothing is left to fetch once the shrink is over.
    expect(ask("picture").status).toBe(404);
  });

  it("the page's script hands on the very bytes it fetched", async () => {
    const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, index) => index % 256));
    const fetched = vi.fn(async (_url: string) => new Response(new Uint8Array(bytes)));
    vi.stubGlobal("fetch", fetched);
    vi.stubGlobal("FileReader", class {
      result = ""; onload = () => {};
      readAsDataURL(blob: Blob) { void blob.arrayBuffer().then((data) => { this.result = `data:${blob.type};base64,${Buffer.from(data).toString("base64")}`; this.onload(); }); }
    });
    try {
      await import("../../src/renderer/model-picture");
      const shrink: (type: string) => Promise<{ mime: string; base64: string }> = Reflect.get(globalThis, "__botlingShrinkPicture");
      expect(await shrink("image/png")).toEqual({ mime: "image/png", base64: bytes.toString("base64") });
      expect(fetched).toHaveBeenCalledWith("picture");
    } finally { vi.unstubAllGlobals(); }
  });
});
