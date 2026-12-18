// The first archive of a chat (`archiveAll`, written at start) names guest replies by the guest bot's profile. A reply from
// a bot that is gone must not stop the core: `Core.bot(id)` throws for an unknown id, and asking it here once took the
// whole core down at start (CI run 50235462503, link-ownership). Gone guests are "Guest bot"; a live one keeps its name.
import { afterEach, expect, it } from "vitest";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { CoreHarness, MAIN } from "../core-harness";
import { swiftLine, tempDir } from "../helpers";

const running: CoreHarness[] = [];
afterEach(async () => { for (const c of running.splice(0)) await c.kill(); });
const GONE = "DEC0DE00-0000-4000-8000-00000000DEC1";

it("archives a chat with a removed guest's reply at start: the core stays up, the guest is Guest bot, a live guest keeps its name", async () => {
  const data = tempDir("archive-speaker-start");
  mkdirSync(join(data, "main"), { recursive: true });
  const folder = join(tempDir("archive-speaker-shop"), "Shop");
  mkdirSync(folder, { recursive: true });
  const first = new CoreHarness(data);
  running.push(first);
  const { botId: shop } = await first.call({ type: "projects.add", folder });
  await first.kill();
  // A chat from before the archive: its folder is not there yet, so the next start writes it whole.
  rmSync(join(data, "main", "archive"), { recursive: true, force: true });
  writeFileSync(join(data, "main", "chat.json"), JSON.stringify([
    swiftLine({ id: randomUUID(), role: "bot", sourceID: shop, text: "from the live guest" }),
    swiftLine({ id: randomUUID(), role: "bot", sourceID: GONE, text: "from the removed guest" }),
  ]));
  const second = new CoreHarness(data);
  running.push(second);
  expect((await second.chat(MAIN)).messages.map((m: { text: string }) => m.text)).toEqual(["from the live guest", "from the removed guest"]);
  const archive = join(data, "main", "archive");
  const text = readdirSync(archive).filter((name) => name.endsWith(".md")).map((name) => readFileSync(join(archive, name), "utf8")).join("");
  expect(text).toMatch(/\] Shop: from the live guest\n/);
  expect(text).toMatch(/\] Guest bot: from the removed guest\n/);
});
