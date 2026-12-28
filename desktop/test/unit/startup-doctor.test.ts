// The start-up Doctor check (it verifies signatures, synchronously) is only a status view: in botlingd it waits for the
// window's first chat snapshot, with the same fallbacks as the held plugin start.
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coreProcessOptions } from "../../src/core/core-process";
import type { Doctor } from "../../src/core/doctor";
import { Core, type CoreOptions } from "../../src/core/server";
import { AfterListen } from "../../src/server/botlingd-after-listen";
import { fakeCli, tempDir, until } from "../helpers";
import { foreign } from "../helpers/typed-fakes";

const cores: Core[] = [];
afterEach(async () => { for (const core of cores.splice(0)) await core.shutdown().catch(() => {}); });

function open(extra: Partial<CoreOptions>) {
  const dataDir = tempDir("startup-doctor");
  const env = { BOTLING_AGENT: "fake", BOTLING_FAKE_CLI: fakeCli, BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_WAITING_SCAN_MS: "0", BOTLING_ROUTINE_TICK_MS: "0", BOTLING_WATCH_MS: "0", BOTLING_QUIT_TIDY_MS: "0" };
  const base = coreProcessOptions({ env, dataDir, outDir: join(dataDir, "unused-out"), emit: () => {}, log: () => {}, node: null, sealer: null, app: null });
  const check = vi.fn(async () => []);
  const core = new Core({ ...base, plugins: null, doctor: foreign<Doctor>({ check }), ...extra });
  cores.push(core);
  return { core, check };
}

describe("the start-up Doctor check", () => {
  it("runs at activation when nothing is held for a window", () => {
    const { check } = open({});
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("waits for the first snapshot, then runs once", async () => {
    const { core, check } = open({ deferPluginStart: true });
    const after = new AfterListen({ noFrontEndMs: 60_000, settleMs: 0, maxMs: 60_000 });
    after.hold(() => core.corePluginWorld.startPlugins(), () => 1, () => {});
    expect(check).not.toHaveBeenCalled();
    after.viewSent();
    await until(() => check.mock.calls.length, { what: "the Doctor check" });
    await core.corePluginWorld.startPlugins();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("still runs when no window connects", async () => {
    const { core, check } = open({ deferPluginStart: true });
    const after = new AfterListen({ noFrontEndMs: 1, settleMs: 0, maxMs: 60_000 });
    after.hold(() => core.corePluginWorld.startPlugins(), () => 0, () => {});
    await until(() => check.mock.calls.length, { what: "the Doctor check" });
  });

  it("waits for the commit of an update candidate", async () => {
    const { core, check } = open({ deferPluginStart: true, deferStartup: true });
    await core.corePluginWorld.startPlugins();
    expect(check).not.toHaveBeenCalled();
    core.activate();
    expect(check).toHaveBeenCalledTimes(1);
  });
});
