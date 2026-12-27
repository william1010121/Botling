// The sidebar Update button's side of a developer build (core/server/dev-install.ts): the card botling.dev posts is offered,
// pressing the button presses that card's first button (one answer, either way), and only the user's window can.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandTypeEnum } from "../../src/contract";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { coreProcessOptions } from "../../src/core/core-process";
import { Core } from "../../src/core/server";
import { COMMAND_SCOPES } from "../../src/protocol/scopes";
import { fakeCli, tempDir } from "../helpers";

const opened: Core[] = [];
afterEach(async () => { for (const core of opened.splice(0)) await core.shutdown().catch(() => {}); });

function open() {
  const dir = tempDir("dev-install");
  mkdirSync(join(dir, "unused-out"), { recursive: true });
  const base = coreProcessOptions({
    env: {
      BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0", BOTLING_ROUTINE_TICK_MS: "0",
      BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    },
    dataDir: dir, outDir: join(dir, "unused-out"), emit: () => {}, log: () => {}, node: null, sealer: null, app: null,
  });
  const core = new Core({ ...base, plugins: null });
  opened.push(core);
  const main = core.mainBot()!;
  const card = (picked: (index: number) => void, version: string) => {
    const id = main.appNotice("Install?", [{ label: "Install and restart" }, { label: "Not now" }], picked);
    core.devInstall.offer(id, { version, warnings: ["bots"] });
    return id;
  };
  const handle = (cmd: unknown) => (core as any).handle(cmd, new AbortController().signal) as Promise<any>;
  return { core, main, card, handle };
}

describe("a developer build waiting for the user", () => {
  it("is offered until its card is answered, and a press is the card's first button, once", async () => {
    const { main, card, handle } = open();
    expect(await handle({ type: "devInstall.view" })).toEqual({ pending: null, workers: 0, turns: 0 });
    const picked = vi.fn();
    const id = card(picked, "4.0.0 (abc1234)");
    expect((await handle({ type: "devInstall.view" })).pending).toEqual({ cardId: id, version: "4.0.0 (abc1234)", warnings: ["bots"] });
    expect(await handle({ type: "devInstall.install", cardId: id })).toEqual({ accepted: true });
    expect(await handle({ type: "devInstall.install", cardId: id })).toEqual({ accepted: false });
    expect(picked.mock.calls).toEqual([[0]]);
    expect(main.records.find((record) => record.id === id)?.chosen).toBe(0);
    expect((await handle({ type: "devInstall.view" })).pending).toBeNull();
  });

  it("goes away when the card is declined in chat, and pressing afterwards installs nothing", async () => {
    const { card, handle } = open();
    const picked = vi.fn();
    const id = card(picked, "a");
    await handle({ type: "chat.choose", botId: MAIN_BOT_ID, messageId: id, index: 1 });
    expect((await handle({ type: "devInstall.view" })).pending).toBeNull();
    expect(await handle({ type: "devInstall.install", cardId: id })).toEqual({ accepted: false });
    expect(picked.mock.calls).toEqual([[1]]);
  });

  it("is replaced by a newer card: the older one is not pressed, and does not come back", async () => {
    const { card, handle } = open();
    const older = vi.fn(), newer = vi.fn();
    const first = card(older, "a");
    const second = card(newer, "b");
    expect(await handle({ type: "devInstall.install", cardId: first })).toEqual({ accepted: false });
    expect(await handle({ type: "devInstall.install", cardId: second })).toEqual({ accepted: true });
    expect((await handle({ type: "devInstall.view" })).pending).toBeNull();
    expect(older).not.toHaveBeenCalled();
    expect(newer.mock.calls).toEqual([[0]]);
  });

  it("is the user's window's alone: no plugin grant names the commands, and only the local machine may send them", () => {
    for (const type of ["devInstall.view", "devInstall.install"] as const) {
      expect(CommandTypeEnum.safeParse(type).success).toBe(false);
      expect(COMMAND_SCOPES[type]).toBe("machine");
    }
  });
});
