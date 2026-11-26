// The core's shutdown writes the restart checkpoint's `ready` last when asked to quit by message.
import { afterEach, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CoreHarness, MAIN } from "../core-harness";
import { tempDir, until } from "../helpers";

const all: CoreHarness[] = [];
afterEach(async () => { for (const c of all.splice(0)) if (c.child.exitCode === null && c.child.signalCode === null) await c.kill("SIGKILL"); });

it("a quit message runs the whole shutdown: the restart checkpoint is ready and the core exits 0", async () => {
  const dir = tempDir("restart-quit-message");
  const core = new CoreHarness(dir, { BOTLING_ROUTINE_TICK_MS: "0", BOTLING_UPDATE_PENDING: "0", BOTLING_IMPORT_FROM: "" });
  all.push(core);
  await core.call({ type: "chat.send", botId: MAIN, text: "/slow" });
  await until(() => core.of("turn.delta").length, { what: "slow reply" });
  core.post({ botling: "prepareRestart", id: 900 });
  expect(await until(() => core.responses.get(900 as unknown as string), { what: "checkpoint" })).toMatchObject({ ok: true });
  const exited = new Promise<number | null>((resolve) => core.child.once("exit", (code) => resolve(code)));
  core.post({ botling: "quit" });
  expect(await exited).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, "restart-continuation.json"), "utf8")).phase).toBe("ready");
}, 30_000);
