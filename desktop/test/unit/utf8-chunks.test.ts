// Text that arrives in chunks is decoded across chunk borders: a UTF-8 character cut in two never becomes U+FFFD.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/core/agent/agy-capabilities", () => ({ agyWorkerRuntimeEnabled: () => false }));
import { AgyMcpBridge, type AgyCommandResult } from "../../src/core/agent/agy-mcp";
import type { StreamItem } from "../../src/core/agent/stream";
import { execute } from "../../src/core/components/commands";
import { runWatch } from "../../src/core/routine-watch";
import { tempDir } from "../helpers";

// "中" is E4 B8 AD: its first byte, then (on the other stream) a whole "文", then the other two bytes.
const SPLIT = "printf '\\344'; sleep 0.3; printf '\\346\\226\\207' >&2; sleep 0.3; printf '\\270\\255'";
const SPLIT_ERR = "printf '\\344' >&2; sleep 0.3; printf '\\270\\255' >&2";

const bridges: AgyMcpBridge[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function bridge(onToolEvent?: (item: StreamItem) => void) {
  const cwd = tempDir("botling-utf8-"); dirs.push(cwd);
  mkdirSync(join(cwd, "profile"));
  const made = new AgyMcpBridge(cwd, join(cwd, "profile"), undefined, undefined, undefined, () => true, onToolEvent);
  bridges.push(made);
  return made;
}
const post = (url: string, content: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "write_file", arguments: { path: "a", content } } }) });

describe("Antigravity tool bridge", () => {
  it("reads a long Chinese request body whole", async () => {
    let seen: unknown;
    const endpoint = await bridge((item) => { if (item.kind === "toolUse") seen = item.input; }).start();
    const content = "中文內容".repeat(60_000); // 720 KB: many TCP chunks
    await (await post(endpoint.url, content)).json();
    expect((seen as { content: string }).content === content).toBe(true);
  });

  it("keeps the request limit at 4 MB of bytes", async () => {
    const endpoint = await bridge().start();
    expect((await post(endpoint.url, "中".repeat(1_500_000))).status).toBe(413);
  });

  it("decodes command output across chunks, stdout and stderr apart", async () => {
    const made = bridge();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    // Full permission runs /bin/sh without sandbox-exec, so only the platform gate is macOS-only.
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    try {
      made.beginTurn();
      const result = await made.invoke("run_command", { command: SPLIT }) as AgyCommandResult;
      expect(result.output).toBe("文中");
    } finally { Object.defineProperty(process, "platform", platform); }
  });
});

describe("other command output", () => {
  it("a watch decodes across chunks, stdout and stderr apart", async () => {
    const dir = tempDir("botling-utf8-"); dirs.push(dir);
    expect((await runWatch(SPLIT, dir)).output).toBe("文中");
  });

  it("a component command decodes its error output across chunks", async () => {
    const dir = tempDir("botling-utf8-"); dirs.push(dir);
    const outcome = await execute(`${SPLIT_ERR}; exit 1`, dir);
    expect(JSON.stringify(outcome)).toContain("中");
    expect(JSON.stringify(outcome)).not.toContain("\ufffd");
  });
});
