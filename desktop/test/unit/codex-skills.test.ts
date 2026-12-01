// Characterize the isolated, bounded RPC probe without waiting for the production deadline.
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { discoverCodexSkills } from "../../src/core/agent/codex-skills";
import { processTreeAdapter, type ManagedProcess, type ProcessTreeAdapter } from "../../src/core/process/tree";
import { tempDir } from "../helpers";

const nativePath = join(tempDir("codex-probe-inventory"), "personal", "SKILL.md");
const native = { path: nativePath, scope: "user", enabled: true };
const list = (...skills: object[]) => ({ data: [{ skills }] });

function world() {
  const scratchDir = tempDir("codex-probe-scratch");
  const home = tempDir("codex-probe-home");
  const probe = (command: string, roots: string[], options: { spawn?: ProcessTreeAdapter["spawn"]; timeoutMs?: number } = {}) =>
    discoverCodexSkills(command, roots, { CODEX_HOME: join(home, ".codex"), CODEX_SQLITE_HOME: join(home, "sqlite") }, home, { ...options, scratchDir });
  const clean = () => expect(readdirSync(scratchDir)).toEqual([]);
  return { home, probe, clean };
}

function rpc(roots: string[] = [], timeoutMs = 300) {
  const fixture = world();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.on("error", () => {}); // A real failed spawn can send an error before its close.
  const terminate = vi.fn(async () => ({ killed: [], forced: false }));
  const result = fixture.probe("codex-fixture", roots, {
    timeoutMs,
    spawn: () => ({ pid: 0, child: child as unknown as ManagedProcess["child"], terminate }),
  });
  const send = (id: number, result: unknown, error?: object) => child.stdout.write(JSON.stringify({ id, result, error }) + "\n");
  return { ...fixture, child, terminate, result, send };
}

describe("isolated Codex skill probe", () => {
  it.each(["error", "close"])("settles on child %s before the timeout or another process event", async event => {
    const { child, result, clean, terminate } = rpc();
    child.emit(event, new Error("fixture exits"));
    const stillPending = Symbol();
    const tick = new Promise(resolve => setImmediate(() => resolve(stillPending)));
    const first = await Promise.race([result, tick]);
    await result; // Allow teardown even when running a mutation that ignores the event.
    expect(first).toBeNull();
    expect(terminate).toHaveBeenCalledOnce();
    clean();
  });

  it.skipIf(process.platform === "win32")("cleans the profile when the executable does not exist", async () => {
    const { home, probe, clean } = world();
    expect(await probe(join(home, "no-such-codex"), [])).toBeNull();
    clean();
  });

  it("cleans the profile and returns null when copying the config fails", async () => {
    const { home, probe, clean } = world();
    mkdirSync(join(home, ".codex", "config.toml"), { recursive: true });
    const spawn = vi.fn();
    expect(await probe("codex-fixture", [], { spawn })).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    clean();
  });

  it("rejects bad JSON even if a valid response follows", async () => {
    const { child, result, send, clean } = rpc();
    send(1, {});
    child.stdout.write("malformed\n");
    send(2, list(native));
    expect(await result).toBeNull();
    clean();
  });

  it("fails at once on a reply with an unknown numeric id, long before the timeout", async () => {
    const { result, send, clean, terminate } = rpc([], 10_000);
    send(1, {});
    send(99, {}); // Nobody asked for id 99.
    const stillPending = Symbol();
    const tick = new Promise(resolve => setTimeout(() => resolve(stillPending), 1_000));
    expect(await Promise.race([result, tick])).toBeNull();
    expect(terminate).toHaveBeenCalledOnce();
    clean();
  });

  it("rejects a valid response over 4 MiB before using its inventory", async () => {
    const { result, send, clean } = rpc();
    send(1, {});
    send(2, { ...list(native), padding: "a".repeat(4 * 1024 * 1024) });
    expect(await result).toBeNull();
    clean();
  });

  it("retains only enabled user skills when mounting roots is refused", async () => {
    const { result, send, clean } = rpc(["/plugin"]);
    send(1, {});
    send(2, list(native, { ...native, scope: "repo", path: "/repo/SKILL.md" }, { ...native, enabled: false, path: "/disabled/SKILL.md" }));
    send(3, undefined, { code: -32601 });
    expect(await result).toEqual({ native: new Set([nativePath]), mounted: new Set() });
    clean();
  });

  it("returns null if the forced re-read fails after mounting", async () => {
    const { result, send, clean } = rpc(["/plugin"]);
    send(1, {});
    send(2, list(native));
    send(3, {});
    send(4, undefined, { code: -32601 });
    expect(await result).toBeNull();
    clean();
  });

  it.skipIf(process.platform === "win32")("times out ten actual child processes and reaps each pid before returning", async () => {
    const { home, probe, clean } = world();
    const command = join(home, "codex-fixture");
    writeFileSync(command, String.raw`#!${process.execPath}
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", line => {
  const call = JSON.parse(line);
  if (call.id === 1) process.stdout.write('{"id":1,"result":{}}\n');
  if (call.id === 2) setTimeout(() => process.stdout.write('{"id":2,"result":{"data":[]}}\n'), 250);
});
`);
    chmodSync(command, 0o700);
    const adapter = processTreeAdapter();
    for (let run = 0; run < 10; run++) {
      let proc!: ManagedProcess;
      const result = await probe(command, [], {
        timeoutMs: 70,
        spawn: (...args) => { proc = adapter.spawn(...args); return proc; },
      });
      // Observe before test cleanup, which always runs even when the termination guard is mutated.
      const gone = proc.gone?.();
      await proc.terminate();
      expect(result).toBeNull();
      expect(gone).toBe(true);
      clean();
    }
  }, 15_000);
});
