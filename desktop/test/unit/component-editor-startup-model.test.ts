// The component editor's model at startup (server.ts): settings.json's `componentEditorModel` is written into the
// library's component-editor.md only when it is a Claude model; any other value (it would go into a YAML line) is
// replaced by the default.
import { performance } from "node:perf_hooks";
import { CoreHarness } from "../core-harness";
import { describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { startCoreInProcess } from "../helpers/core-in-process";

/** Starts a core on a data folder whose settings.json holds `settings`, and returns the editor file the library got. */
async function editorFile(mode: string, settings: Record<string, unknown>) {
  const dir = tempDir("editor-startup-model");
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
  const env = { BOTLING_COMPONENT_SCAN_MS: "0", BOTLING_ROUTINE_TICK_MS: "0" };
  const start = performance.now();
  const baseline = mode === "spawn" ? new CoreHarness(dir, { ...env, BOTLING_BUILTIN_PLUGINS: join(dir, "no-builtins") }) : null;
  const inProcess = baseline ? null : startCoreInProcess({ dataDir: dir, engine: "fake", env });
  try {
    const cmd = { type: "chat.snapshot", botId: MAIN_BOT_ID } as const;
    if (baseline) await baseline.call(cmd);
    else await inProcess!.client.request(cmd);
    return readFileSync(join(dir, "plugins", "ccb-core", "claude", "agents", "component-editor.md"), "utf8");
  } finally {
    if (baseline) await baseline.kill("SIGKILL");
    else await inProcess!.stop();
    console.log(`T7 timing component-editor-startup-model ${mode} ${(performance.now() - start).toFixed(3)}`);
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.each(["spawn", "in-process"])("%s component editor model", (mode) => {
  it.each(["claude-fable-5-2", "claude-opus-5-5[1m]", "haiku"])("a saved Claude model (%s) is the editor's model", async (model) => {
    expect(await editorFile(mode, { componentEditorModel: model })).toContain(`\nmodel: ${model}\n`);
  });

  it.each(["gpt-6-luna", "opus\nx: y", "claude-x\ntools: Bash", 7])("a saved value that is not a Claude model (%j) gives the default and adds no line of its own", async (model) => {
    const text = await editorFile(mode, { componentEditorModel: model });
    expect(text).toContain("\nmodel: sonnet\n");
    expect(text).not.toMatch(/^x: y$/m);
    expect(text).not.toMatch(/^tools: Bash$/m);
  });
});
