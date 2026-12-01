// Real core handlers behind the slot runtime and SQLite writer. Engine processes stay outside these tests.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Command } from "../../src/contract";
import { HEAD_CAPABILITIES, type HeadAdapter } from "../../src/core/agent/head-adapter";
import { Bot } from "../../src/core/bot";
import type { AgentHead, Turn } from "../../src/core/bot/types";
import { Layout } from "../../src/core/store/workspace";
import { CmdBody } from "../../src/protocol";
import { cmdHash } from "../../src/server/slots";
import { LEGACY_OUTCOME_UNKNOWN, legacyReservation } from "../../src/server/slots/legacy-reservations";
import { durabilityGate, migrate, openWriterDb, Writer } from "../../src/server/store";
import { fixture as workerFixture, PROJECT, OTHER, W1, W2 } from "../agent-owner-fake";
import { writeLibrary } from "../fixtures/components";
import { fake } from "../helpers/typed-fakes";
import { harness, outcomeOf, type Harness } from "./server-intents-harness";
import { EPOCH_A } from "./server-slots-harness";

const scope = { scope: "local" } as const;
const unknownOutcome = { kind: "refused", reason: "invalid", detail: LEGACY_OUTCOME_UNKNOWN };
const pluginName = "replay-helper";
const source = "https://example.test/replay-helper";
const runtimes: Harness[] = [];
const fixtures: Fixture[] = [];

type Fixture = ReturnType<typeof workerFixture>;
interface Scenario {
  cmd: Command;
  result: unknown;
  assertEffect(): void;
  beforeReplay?(): Promise<void>;
}
type Prepare = (f: Fixture) => Scenario;

afterEach(async () => {
  for (const h of runtimes.splice(0)) {
    h.close();
    await h.writer.close();
    h.db.close();
  }
  for (const f of fixtures.splice(0)) {
    await f.core.shutdown();
    for (const dir of [f.dir, f.folder]) rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function bodyOf(h: Harness, cmd: Command, target = "botId" in cmd ? `bot:${cmd.botId}` : h.serverStream): CmdBody {
  return CmdBody.parse({ slot: { origin: "desktop", originEpoch: EPOCH_A, target, n: 1 }, cmd, floor: 1, inc: h.inc });
}

async function start(shared?: Parameters<typeof harness>[1]): Promise<Harness> {
  const h = await harness({}, shared);
  runtimes.push(h);
  await h.runtime.idle();
  return h;
}

function useCore(h: Harness, { core }: Fixture, beforeDispatch?: () => void) {
  return vi.spyOn(h.engine, "run").mockImplementation((cmd) => {
    beforeDispatch?.();
    return core.handle(cmd, new AbortController().signal);
  });
}

function pluginManifest(folder: string, version: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({
    name: pluginName, displayName: "Replay Helper", version, engines: { ccb: "^2.0.0" }, ccb: {},
  }));
}

function commitFixture(f: Fixture, path: string): void {
  const git = f.core.maintainer.git;
  expect(git.run(["add", "-A", "--", path]).ok).toBe(true);
  expect(git.run(["commit", "-qm", "fixture edit", "--", path]).ok).toBe(true);
}

const pluginRevert: Prepare = (f) => {
  const { dir, core } = f;
  const installed = join(dir, "plugins", pluginName);
  const previous = join(dir, "plugin-previous", pluginName);
  pluginManifest(installed, "2.0.0");
  pluginManifest(previous, "1.0.0");
  writeFileSync(`${previous}.json`, JSON.stringify({ version: "1.0.0", source }));
  core.plugins.registry.noteInstalled(pluginName, source);
  const git = core.maintainer.git;
  git.prepare();

  return {
    cmd: { type: "plugins.revert", name: pluginName },
    result: expect.any(Object),
    assertEffect() {
      expect(readFileSync(join(installed, "package.json"), "utf8")).toContain('"version":"1.0.0"');
      expect(readFileSync(join(previous, "package.json"), "utf8")).toContain('"version":"2.0.0"');
      expect(git.run(["log", "--format=%s", "--", pluginName]).output.split("\n")).toEqual([
        `Revert ${pluginName} to 1.0.0`, "Botling plugin library",
      ]);
    },
  };
};

const botRestart: Prepare = ({ core }) => {
  const bot = core.mainBot()!;
  const finish = vi.fn(() => { bot.head = null; });
  const head = fake<HeadAdapter>({
    engine: bot.engine, capabilities: HEAD_CAPABILITIES[bot.engine], running: true,
    exited: Promise.resolve(), finish,
  }) as AgentHead;
  const send = vi.fn();
  const replacement = fake<AgentHead>({ ...head, send });
  bot.head = head;
  const deliver = vi.spyOn(bot, "deliver");
  vi.spyOn(bot, "ensureHead").mockImplementation(() => (bot.head = replacement));
  return {
    cmd: { type: "bot.restart", botId: bot.id },
    result: { restart: "next-message" },
    async beforeReplay() {
      expect(bot.restartPending).toBe(true);
      const turn = bot.newTurn("app", "Work after restart", null);
      bot.begin(turn);
      await deliver.mock.results[0]!.value;
      expect(bot.head).toBe(replacement);
      expect(send).toHaveBeenCalledTimes(1);
      bot.finishTurn(turn, "stopped");
    },
    assertEffect() {
      expect(finish).toHaveBeenCalledTimes(1);
      expect(bot.restartPending).toBe(false);
    },
  };
};

const agentGroup: Prepare = ({ core, bots, host, registry }) => {
  const agentIds = [W1, W2].map((id) => registry.byNative(PROJECT, "codex", id)!.id);
  return {
    cmd: { type: "agent.group", botId: PROJECT, subagentIds: [W1, W2], name: "Client" },
    result: { ownerBotId: expect.any(String), agentIds },
    assertEffect() {
      const children = core.profiles.filter((p) => p.parent === PROJECT);
      expect(children).toHaveLength(1);
      const child = children[0]!;
      expect(child.name).toBe("Client");
      expect([host.owners.get(W1)?.botId, host.owners.get(W2)?.botId]).toEqual([child.id, child.id]);
      expect(bots.get(child.id)!.lines().filter((line) => line.role === "relay")).toHaveLength(1);
    },
  };
};

const subbotDiscuss: Prepare = ({ dir }) => ({
  cmd: { type: "subbot.discuss", botId: PROJECT },
  result: { subBotId: expect.any(String) },
  assertEffect() {
    const rows: { parent?: string; name: string; ephemeral?: boolean }[] =
      JSON.parse(readFileSync(Layout.projectsFile(dir), "utf8"));
    expect(rows.filter((row) => row.parent === PROJECT)).toEqual([
      expect.objectContaining({ name: "Discuss", ephemeral: true }),
    ]);
  },
});

const componentReport: Prepare = ({ core, bots }) => ({
  cmd: { type: "component.report", botId: PROJECT, name: "status", text: "Make it blue.", images: [], rect: null, problem: false },
  result: { sent: true },
  assertEffect() {
    const reports = bots.get(core.maintainerId)!.lines().filter((line) =>
      line.role === "relay" && line.text.includes("Make it blue."));
    expect(reports).toHaveLength(1);
  },
});

const componentRevert: Prepare = (f) => {
  const { dir, core } = f;
  const path = "ccb-components/components/status/template.html";
  const template = join(dir, "plugins", path);
  writeLibrary(dir, ["status"]);
  core.components.library.rescan();
  const git = core.maintainer.git;
  git.prepare();
  writeFileSync(template, "<div>changed once</div>");
  commitFixture(f, path);
  writeFileSync(template, "<div>changed twice</div>");
  commitFixture(f, path);
  return {
    cmd: { type: "component.revert", name: "status" },
    result: { reverted: true, problem: null },
    assertEffect() {
      expect(readFileSync(template, "utf8")).toBe("<div>changed once</div>");
      const { output } = git.run(["log", "--format=%s", "--", path]);
      expect(output.split("\n").filter((entry) => entry === "Revert component status to the previous version")).toHaveLength(1);
    },
  };
};

const chatFeedback: Prepare = ({ dir, bots }) => {
  writeFileSync(Layout.settings(dir), JSON.stringify({ developerMode: true, developerProjectID: PROJECT }));
  const from = bots.get(OTHER)!;
  from.records.push({ id: "flagged-line", role: "bot", text: "Original reply.", date: 1 });
  return {
    cmd: { type: "chat.feedback", botId: OTHER, messageId: "flagged-line", text: "This number is wrong.", images: [], rect: null },
    result: { sent: true },
    assertEffect() {
      expect(readFileSync(join(dir, "feedback.md"), "utf8").match(/^## /gm)).toHaveLength(1);
      expect(bots.get(PROJECT)!.lines().filter((line) => line.role === "relay" && line.feedback)).toHaveLength(1);
    },
  };
};

function setupCore() {
  const f = workerFixture("codex");
  fixtures.push(f);
  f.core.activated = true;
  // Leave the real relay lines, file writes, and ownership changes intact; don't launch an agent.
  vi.spyOn(Bot.prototype, "deliverTo").mockReturnValue(fake<Turn>({ id: "fixture-turn", messageId: "fixture-reply" }));
  return f;
}

function failReceipt(h: Harness): void {
  h.db.exec(`
    CREATE TEMP TRIGGER fail_legacy_receipt BEFORE INSERT ON receipts
    BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END;
  `);
}

it("plugins.approvalAsk can recompute the sheet after a receipt failure without posting or granting anything", async () => {
  const h = await start();
  const f = setupCore();
  const { dir, core, bots } = f;
  pluginManifest(join(dir, "plugins", pluginName), "1.0.0");
  core.plugins.registry.rescan(true);
  const bot = bots.get(PROJECT)!;
  const folder = bot.commandFolder;
  const command = "printf fixture";
  const before = bot.lines().length;
  const body = bodyOf(h, { type: "plugins.approvalAsk", name: pluginName, botId: PROJECT, command, folder });
  const run = useCore(h, f);
  const wrong = bodyOf(h, body.cmd, "bot:another-bot");
  expect(outcomeOf(await h.runtime.receive(wrong, scope))).toMatchObject({ kind: "refused", reason: "invalid" });
  expect(run).not.toHaveBeenCalled();
  h.db.exec(`
    CREATE TEMP TRIGGER forbid_approval_ask_reservation BEFORE INSERT ON legacy_reservations
    BEGIN SELECT RAISE(ABORT, 'unexpected reservation for read-only approval ask'); END;
  `);
  failReceipt(h);
  await expect(h.runtime.receive(body, scope)).rejects.toThrow("injected receipt failure");
  expect(bot.lines()).toHaveLength(before);
  expect(existsSync(join(dir, "approved-commands.json"))).toBe(false);

  h.db.exec("DROP TRIGGER fail_legacy_receipt");
  expect(outcomeOf(await h.runtime.receive(body, scope))).toEqual({
    kind: "applied", result: { needsApproval: { command, folder, card: "Replay Helper", detail: null } },
  });
  expect(run).toHaveBeenCalledTimes(2);
  expect(bot.lines()).toHaveLength(before);
  expect(core.components.commands.isApproved(command, folder)).toBe(false);
  expect(existsSync(join(dir, "approved-commands.json"))).toBe(false);
});

describe.each<readonly [Command["type"], Prepare]>([
  ["plugins.revert", pluginRevert], ["bot.restart", botRestart], ["agent.group", agentGroup],
  ["subbot.discuss", subbotDiscuss], ["component.report", componentReport],
  ["component.revert", componentRevert], ["chat.feedback", chatFeedback],
])("%s", (_type, prepare) => {
  function setup() {
    const f = setupCore();
    return { f, scenario: prepare(f) };
  }

  it("refuses a wrong target before dispatch, then returns the original receipt after a lost reply", async () => {
    const h = await start();
    const { f, scenario } = setup();
    const run = useCore(h, f);
    const body = bodyOf(h, scenario.cmd);
    const wrong = bodyOf(h, scenario.cmd, "bot:another-bot");
    expect(outcomeOf(await h.runtime.receive(wrong, scope))).toMatchObject({ kind: "refused", reason: "invalid" });
    expect(legacyReservation(h.db, wrong.slot)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();

    const first = await h.runtime.receive(body, { ...scope, reply: () => { /* drop the reply */ } });
    expect(outcomeOf(first)).toEqual({ kind: "applied", result: scenario.result });
    await scenario.beforeReplay?.();
    const reply = vi.fn();
    expect(await h.runtime.receive(body, { ...scope, reply })).toEqual({ ...first, fresh: false });
    if (first.status !== "result") throw new Error("Missing committed receipt");
    expect(reply).toHaveBeenCalledExactlyOnceWith(first.message);
    expect(run).toHaveBeenCalledExactlyOnceWith(body.cmd);
    scenario.assertEffect();
  });

  it("settles a failed receipt as outcome unknown on resend in the same runtime", async () => {
    const h = await start();
    const { f, scenario } = setup();
    const body = bodyOf(h, scenario.cmd);
    const run = useCore(h, f);
    failReceipt(h);
    await expect(h.runtime.receive(body, scope)).rejects.toThrow("injected receipt failure");
    expect(legacyReservation(h.db, body.slot)).toBe(cmdHash({ cmd: body.cmd, ...scope }));
    await scenario.beforeReplay?.();
    h.db.exec("DROP TRIGGER fail_legacy_receipt");

    expect(outcomeOf(await h.runtime.receive(body, scope))).toEqual(unknownOutcome);
    expect(outcomeOf(await h.runtime.receive(body, scope))).toEqual(unknownOutcome);
    expect(legacyReservation(h.db, body.slot)).toBeUndefined();
    expect(run).toHaveBeenCalledExactlyOnceWith(body.cmd);
    scenario.assertEffect();
  });

  it("settles as outcome unknown after the handler runs and the receipt transaction fails", async () => {
    const { f, scenario } = setup();
    const file = join(f.dir, "server.db");
    const db = openWriterDb(file);
    migrate(db);
    const writer = new Writer(db, { durability: durabilityGate(db) });
    const h = await start({ db, writer, slots: new Map() });
    const body = bodyOf(h, scenario.cmd);
    let reservationAtDispatch: string | undefined;
    const run = useCore(h, f, () => { reservationAtDispatch = legacyReservation(db, body.slot); });
    failReceipt(h);
    await expect(h.runtime.receive(body, scope)).rejects.toThrow("injected receipt failure");
    const hash = cmdHash({ cmd: body.cmd, ...scope });
    expect(reservationAtDispatch).toBe(hash);
    expect(legacyReservation(db, body.slot)).toBe(hash);
    await scenario.beforeReplay?.();
    scenario.assertEffect();
    h.close();
    await writer.close();
    db.close();
    runtimes.splice(runtimes.indexOf(h), 1);

    // Reopen the file with a new runtime and engine. The temporary receipt trigger is connection-local.
    const reopened = openWriterDb(file);
    const h2 = await start({ db: reopened, writer: new Writer(reopened), slots: new Map() });
    const rerun = useCore(h2, f);
    expect(legacyReservation(reopened, body.slot)).toBeUndefined();
    expect(outcomeOf(await h2.runtime.receive(body, scope))).toEqual(unknownOutcome);
    expect(outcomeOf(await h2.runtime.receive(body, scope))).toEqual(unknownOutcome);
    expect(run).toHaveBeenCalledExactlyOnceWith(body.cmd);
    expect(rerun).not.toHaveBeenCalled();
    scenario.assertEffect();
  });
});
