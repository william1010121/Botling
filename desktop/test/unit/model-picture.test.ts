// A picture too large for the model (or in a type it cannot view) is never left out in silence: the engine is handed
// the small copy the window made, or the chat says the bot could not view it. The original stays attached as it is.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir, until } from "../helpers";
import { CoreHarness, MAIN } from "../core-harness";
import { modelPicture } from "../../src/core/model-picture";
import { prepareModelPictures } from "../../src/main/model-picture";

vi.mock("electron", () => ({ BrowserWindow: class {}, nativeImage: {} }));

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
const notices = (messages: any[]) => messages.filter((line) => line.role === "notice" && line.text.includes("could not view")).map((line) => line.text);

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
    writeFileSync(join(outside, "photo.heic"), "heic");
    const messages = await send(core(dir), [join(outside, "big.png"), join(outside, "photo.heic")]);
    expect(logged(join(dir, "claude-input.log")).at(-1).images).toBeUndefined();
    expect(notices(messages)).toHaveLength(1);
    expect(notices(messages)[0]).toContain("big.png, photo.heic");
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
