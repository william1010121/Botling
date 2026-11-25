// Run after building both checkouts with V4_UPGRADE_V323_SOURCE set to the clean v3.2.3-v3 worktree.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";
import type { WorkerLedgerRecord } from "../../src/core/worker-core";
import type { RestartEntry } from "../../src/core/restart-continuation";
import type { MessageOf, Slot } from "../../src/protocol";
import { BotlingdProcess, botlingdEnv, mainBotOf, ScriptClient, testRoot } from "../botlingd-harness";
import { until } from "../helpers";

const V3_RELEASE = "7423a2db1213366a8f9f95da7d2ad8c133abb1c3";
const V3_CHECKOUT = process.env.V4_UPGRADE_V323_SOURCE;
const REPLAY_CANARY = "Synthetic instruction held at the old release's durable claim.";
const FIXTURE_REPORT = "Synthetic completed report from the shipped V3 ledger.";
const LEGACY_REPORT = "Synthetic completed report from the old engine journal.";
const fixtureImage = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2nUAAAAASUVORK5CYII=",
  "base64",
);
type ChatLine = { id: string; role: string; text: string };

async function snapshot(client: ScriptClient, botId: string) {
  const reply = await client.req({ type: "chat.snapshot", botId });
  expect(reply).toMatchObject({ ok: true });
  return (reply as { result: { chat: { messages: ChatLine[] }; bots: { id: string }[] } }).result;
}

async function seedOldJournals(
  source: string, root: string, env: Record<string, string>, dataDir: string,
  botId: string, sessionId: string, userId: string,
) {
  const seedScript = join(root, "seed-from-v323.cjs");
  await build({
    stdin: { resolveDir: join(source, "desktop"), loader: "ts", contents: `
      import { join } from "node:path";
      import { readFileSync } from "node:fs";
      import { WorkerLedger } from "./src/core/worker-core/ledger";
      import { ClaudeLegacyStore } from "./src/core/worker-core/migrate";
      import { RestartJournal } from "./src/core/restart-continuation";
      const { dataDir, workers, entry } = JSON.parse(readFileSync(0, "utf8"));
      new WorkerLedger(join(dataDir, "main", "worker-ledger.json")).save([workers[0]]);
      new ClaudeLegacyStore(join(dataDir, "main", "claude-workers.json")).save([workers[1]]);
      const journal = new RestartJournal(dataDir);
      journal.prepare([entry]);
      journal.ready();
      // Simulate a crash between claiming durably and dispatching to the provider.
      journal.recover(() => process.exit(0), () => process.exit(2));
      process.exitCode = 3;
    ` },
    outfile: seedScript, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
  });
  const completed: WorkerLedgerRecord = {
    v: 3, id: randomUUID(), engine: "claude", adapter: "claude-process", name: "Synthetic archived worker",
    instructions: "Already finished.", type: null, ownerSessionId: sessionId, run: 2, status: "done",
    report: { state: "acknowledged", text: FIXTURE_REPORT, status: "done", attempts: 1 },
    conversationId: randomUUID(), processes: [], createdAt: 1, runStartedAt: 2, endedAt: 3, engineData: { sessionStarted: true },
  };
  const legacy: WorkerLedgerRecord = {
    ...completed, id: randomUUID(), name: "Synthetic legacy worker", run: 1, conversationId: randomUUID(),
    report: { ...completed.report, text: LEGACY_REPORT },
  };
  const entry: RestartEntry = {
    botId, sessionId, sessionStarted: true, engine: "claude", continue: true,
    turnId: randomUUID(), messageId: randomUUID(), userId, queued: [{
      words: REPLAY_CANARY, origin: "app", userId: null, turnId: randomUUID(), messageId: randomUUID(),
      handoffId: null, conducted: false,
    }],
  };
  execFileSync(process.execPath, [seedScript], {
    cwd: root, env, input: JSON.stringify({ dataDir, workers: [completed, legacy], entry }), timeout: 10_000,
  });
  return { completed, legacy };
}

it.skipIf(!V3_CHECKOUT || process.platform === "win32")(
  "keeps a released V3 bot, its chat, artifact and workers across two real candidate boots without replay",
  async () => {
    const source = realpathSync.native(V3_CHECKOUT!);
    expect(execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(V3_RELEASE);
    expect(execFileSync("git", ["-C", source, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" })).toBe("");
    const oldServer = join(source, "desktop", "out", "server", "main.cjs");
    expect(existsSync(oldServer), "build desktop in the released V3 checkout first").toBe(true);

    const root = testRoot("v4-upgrade");
    const dataDir = join(root, "data");
    const home = join(root, "home");
    const attempts = join(root, "candidate-cli-input.jsonl");
    const launches = join(root, "candidate-cli-launches.jsonl");
    const oldLaunches = join(root, "v3-cli-launches.jsonl");
    const env = {
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"), BOTLING_APP_DATA_DIR: join(root, "app"),
      ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GOOGLE_API_KEY: "", BOTLING_SERVER_BACKUP_CHECK_MS: "0",
    };
    const clients: ScriptClient[] = [];
    const daemons: BotlingdProcess[] = [];
    async function boot(script?: string) {
      const daemon = new BotlingdProcess(dataDir, script
        ? { ...env, BOTLING_FAKE_CLI: join(source, "desktop", "test", "fixtures", "fake-claude.mjs"), FAKE_CLAUDE_LOG: oldLaunches }
        : { ...env, FAKE_CLAUDE_INPUT: attempts, FAKE_CLAUDE_LOG: launches }, script);
      daemons.push(daemon);
      await daemon.ready();
      const client = new ScriptClient("synthetic-v4-upgrade");
      clients.push(client);
      const welcome = await client.connect(daemon.socket, daemon.token);
      return { daemon, client, welcome };
    }
    try {
      mkdirSync(home);
      const image = join(root, "synthetic.png");
      writeFileSync(image, fixtureImage, { flag: "wx" });
      const url = pathToFileURL(image).href;
      const old = await boot(oldServer);
      const botId = mainBotOf(dataDir);
      await old.client.sub(old.client.srv);
      const serverSnap = await old.client.wait((m): m is MessageOf<"snap"> => m.t === "snap" && m.stream === old.client.srv, "V3 server snapshot");
      const stream = `bot:${botId}` as const;
      await old.client.sub(stream);
      await old.client.wait((m): m is MessageOf<"snap"> => m.t === "snap" && m.stream === stream, "V3 bot snapshot");
      const slot: Slot = { origin: old.client.deviceId, originEpoch: old.client.originEpoch, target: stream, n: 1 };
      const words = `/say Synthetic V3 artifact ![fixture](${url})`;
      old.client.cmd(slot, { type: "chat.send", botId, text: words }, serverSnap.logId);
      const result = await old.client.wait(
        (m): m is MessageOf<"cmd.result"> => m.t === "cmd.result" && m.slot.n === slot.n && m.slot.originEpoch === slot.originEpoch,
        "V3 chat send outcome",
      );
      expect(result.outcome.kind).toBe("applied");
      const finished = await until(() => old.client.entriesOf(stream).find(entry => entry.kind === "turn.finished"), { what: "V3 reply persisted" });
      const replyId = (finished.body as { messageId: string }).messageId;
      const before = await snapshot(old.client, botId);
      const user = before.chat.messages.find(line => line.role === "user" && line.text === words);
      if (!user?.id) throw new Error("The old daemon did not keep the synthetic user line.");
      const getArtifact = async (client: ScriptClient) => {
        const response = await client.content({ t: "content.find", botId, line: replyId, url });
        return response.t === "content.found" ? response.ref : null;
      };
      const artifact = await until(() => getArtifact(old.client), { what: "V3 content reference" });
      old.client.close();
      expect(await old.daemon.stop()).toBe(0);
      rmSync(image);

      const session = JSON.parse(readFileSync(oldLaunches, "utf8").trim().split("\n")[0]) as { session: string };
      expect(session.session).toMatch(/^[0-9a-f-]{36}$/i);
      const { completed, legacy } = await seedOldJournals(source, root, botlingdEnv(dataDir, env), dataDir, botId, session.session, user.id);
      const ledgerFile = join(dataDir, "main", "worker-ledger.json");
      const legacyFile = join(dataDir, "main", "claude-workers.json");
      const restartFile = join(dataDir, "restart-continuation.json");
      const originalLegacy = readFileSync(legacyFile);
      expect(JSON.parse(readFileSync(restartFile, "utf8")).entries[0].state).toBe("claimed");
      let firstNoticeId: string | undefined;
      let firstLedger: unknown;
      for (const bootNumber of [1, 2]) {
        const current = await boot();
        expect(current.welcome.serverId).toBe(old.welcome.serverId);
        expect(mainBotOf(dataDir)).toBe(botId);
        const shown = await snapshot(current.client, botId);
        expect(shown.bots.map(bot => bot.id).sort()).toEqual(before.bots.map(bot => bot.id).sort());
        for (const line of before.chat.messages) {
          expect(shown.chat.messages.filter(candidate => candidate.id === line.id)).toEqual([expect.objectContaining(line)]);
        }
        const notices = shown.chat.messages.filter(line => line.text.includes("Continuation delivery is uncertain after a crash."));
        expect(notices).toHaveLength(1);
        if (bootNumber === 1) firstNoticeId = notices[0].id;
        expect(notices[0].id).toBe(firstNoticeId);
        expect(shown.chat.messages.some(line => line.role === "user" && line.text === REPLAY_CANARY)).toBe(false);

        expect(await getArtifact(current.client)).toEqual(expect.objectContaining({
          id: artifact.id, owner: artifact.owner, entry: artifact.entry,
        }));
        const file = await current.client.content({ t: "content.open", owner: artifact.owner, id: artifact.id, variant: "original", entry: artifact.entry });
        expect(file).toMatchObject({ t: "content.file", type: "image/png" });
        expect(readFileSync((file as MessageOf<"content.file">).path)).toEqual(fixtureImage);
        current.client.close();
        expect(await current.daemon.stop()).toBe(0);

        const ledger = JSON.parse(readFileSync(ledgerFile, "utf8"));
        if (bootNumber === 1) firstLedger = ledger;
        expect(ledger).toEqual(firstLedger);
        expect(ledger.records).toHaveLength(2);
        expect(ledger.records).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: completed.id, conversationId: completed.conversationId, run: 2, status: "done", report: completed.report }),
          expect.objectContaining({ id: legacy.id, conversationId: legacy.conversationId, run: 1, status: "done", report: expect.objectContaining({ text: LEGACY_REPORT, state: "acknowledged" }) }),
        ]));
        expect(ledger.imported.filter((row: { file: string }) => row.file === legacyFile)).toHaveLength(1);
        expect(readFileSync(legacyFile)).toEqual(originalLegacy);
        expect(JSON.parse(readFileSync(restartFile, "utf8")).entries[0]).toMatchObject({ botId, sessionId: session.session, state: "blocked" });
        expect(existsSync(attempts)).toBe(false);
        expect(existsSync(launches)).toBe(false);
      }
    } finally {
      for (const client of clients) client.close();
      for (const daemon of daemons) await daemon.stop("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000,
);
