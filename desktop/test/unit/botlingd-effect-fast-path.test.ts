import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("effect/Effect", () => { throw new Error("Effect loaded on a botlingd fast path"); });
vi.mock("effect/Schema", () => { throw new Error("Effect Schema loaded on a botlingd fast path"); });
vi.mock("../../src/core/server", () => { throw new Error("Core loaded on a botlingd fast path"); });
vi.mock("../../src/protocol/frame", () => { throw new Error("Wire codec loaded on a botlingd fast path"); });

it("runs status and stop without loading the daemon or wire codec", async () => {
  const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "botlingd-fast-"));
  const socket = join(root, "d.sock");
  vi.stubEnv("BOTLING_SERVER_DATA_DIR", root);
  vi.stubEnv("BOTLING_SERVER_SOCKET", socket);
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const { main } = await import("../../src/server/main");
    await main(["status", "--json"]);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
      dataDir: root, socket, running: false, answers: false,
    });
    stdout.mockClear();
    await main(["stop"]);
    expect(stdout).toHaveBeenCalledWith("botlingd is not running.\n");
  } finally {
    stdout.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
