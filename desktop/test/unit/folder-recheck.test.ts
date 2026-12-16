// A bot whose folder is on an external disk (a link into a volume that is not mounted): the core starts while the disk
// is out, so the bot is blocked and says why. When the disk comes back the bot works again without a restart, and when
// it goes away again the bot is blocked again, quietly: its routines do not log an ENOENT for the missing folder.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, until } from "../helpers";
import { CoreHarness } from "../core-harness";
import { projectProfile } from "../../src/core/store/workspace";

const harnesses: CoreHarness[] = [];
afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.kill("SIGKILL");
});

const BOT = "6A0B0000-0000-4000-8000-0000000000F1";

describe("a bot's folder that comes and goes", () => {
  it("is checked again: blocked while the folder is gone, usable once it is back, without a restart", async () => {
    const dir = tempDir("folder-recheck");
    const target = join(dir, "ssd", "NYCU");
    const link = join(dir, "Desktop", "NYCU");
    mkdirSync(join(dir, "Desktop"), { recursive: true });
    symlinkSync(target, link);
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "projects.json"), JSON.stringify([{ id: BOT, name: "NYCU", folder: link, avatar: "circle" }]));
    const c = new CoreHarness(join(dir, "data"), { BOTLING_ROUTINE_TICK_MS: "100" });
    harnesses.push(c);

    const row = async () => (await c.call({ type: "chat.snapshot", botId: BOT })).bots.find((bot: any) => bot.id === BOT);
    const told = (problem: RegExp | null) => c.of("bot.updated").some((e: any) => e.event.bot.id === BOT && (problem ? problem.test(e.event.bot.problem ?? "") : e.event.bot.problem === null));

    // The disk is out at start: blocked, and it says so.
    expect((await row()).problem).toMatch(/is not there/);
    await expect(c.call({ type: "chat.send", botId: BOT, text: "t" })).rejects.toThrow(/conflict: Its folder .* is not there/);

    // The disk comes back: the row is told again (the banner goes), and a message is taken.
    mkdirSync(target, { recursive: true });
    await until(() => told(null), { what: "bot.updated with no problem" });
    expect((await row()).problem).toBeNull();
    await expect(c.call({ type: "chat.send", botId: BOT, text: "hello" })).resolves.toMatchObject({ turnId: expect.any(String) });

    // The disk goes out again while the core runs.
    const updates = c.of("bot.updated").length;
    rmSync(join(dir, "ssd"), { recursive: true, force: true });
    await until(() => c.of("bot.updated").slice(updates).some((e: any) => e.event.bot.id === BOT && /is not there/.test(e.event.bot.problem ?? "")), { what: "bot.updated with the folder problem" });
    expect((await row()).problem).toMatch(/is not there/);
    await expect(c.call({ type: "chat.send", botId: BOT, text: "again" })).rejects.toThrow(/conflict: Its folder .* is not there/);
    // The clock ran with the folder gone (the problem is found on its tick): its routines did not say ENOENT in the chat.
    const chat = await c.chat(BOT);
    expect(chat.messages.filter((m: any) => /^Routines:/.test(m.text ?? ""))).toEqual([]);
  }, 30_000);

  it("a path that is a file, not a folder, is a problem; the same profile reads null once a folder is there", () => {
    const dir = tempDir("folder-recheck-file");
    const folder = join(dir, "NYCU");
    writeFileSync(folder, "not a folder");
    const profile = projectProfile(join(dir, "data"), { id: BOT, name: "NYCU", folder, avatar: "circle" });
    expect(profile.problem).toMatch(/is not there/);
    rmSync(folder);
    mkdirSync(folder);
    expect(profile.problem).toBeNull();
  });
});
