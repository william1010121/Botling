import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { captureHtmlPreview } from "../../src/core/app-tools/html-preview-browser";
import type { Bot } from "../../src/core/bot";
import type { BotContext } from "../../src/core/bot/context";
import { BotHead } from "../../src/core/bot/head";
import type { AgentHead, BotOptions, Turn } from "../../src/core/bot/types";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

vi.mock("../../src/core/app-tools/html-preview-browser", () => ({ captureHtmlPreview: vi.fn() }));

const dirs: string[] = [];
function folder() {
  const dir = tempDir("chat-html-file");
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

function coordinator(root: string) {
  const head = fake<AgentHead>({ running: true });
  const turn = fake<Turn>({ head, open: true, origin: "user", messageId: "reply" });
  const host = fake<Bot>({ turn });
  const subject = new BotHead(host, fake<BotContext>({
    profile: fake<BotContext["profile"]>({ folder: root }), options: fake<BotOptions>({}),
  }));
  subject.attach(head);
  return (args: Record<string, unknown>) => subject["botTool"](head, "html_preview", args, "coordinator");
}

it("previews an absolute HTML file from the calling bot's folder", async () => {
  const root = folder();
  const file = join(root, "chart.html");
  writeFileSync(file, "<p>From disk</p>");
  vi.mocked(captureHtmlPreview).mockResolvedValue({ contentHeight: 90, screenshotHeight: 90, png: Buffer.alloc(1) });
  await coordinator(root)({ file });
  expect(vi.mocked(captureHtmlPreview).mock.lastCall?.[0]).toContain("<p>From disk</p>");
});
