// The component editor's model at startup (server.ts): settings.json's `componentEditorModel` is written into the
// library's component-editor.md only when it is a Claude model; any other value (it would go into a YAML line) is
// replaced by the default.
import { describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { startCoreInProcess } from "../helpers/core-in-process";

/** Starts a core on a data folder whose settings.json holds `settings`, and returns the editor file the library got. */
async function editorFile(settings: Record<string, unknown>) {
  const dir = tempDir("editor-startup-model");
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
  const { client, stop } = startCoreInProcess({ dataDir: dir, engine: "fake", env: { BOTLING_COMPONENT_SCAN_MS: "0" } });
  try {
    await client.request({ type: "chat.snapshot", botId: MAIN_BOT_ID });
    return readFileSync(join(dir, "plugins", "ccb-core", "claude", "agents", "component-editor.md"), "utf8");
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the component editor's model at startup", () => {
  it.each(["claude-fable-5-2", "claude-opus-5-5[1m]", "haiku"])("a saved Claude model (%s) is the editor's model", async (model) => {
    expect(await editorFile({ componentEditorModel: model })).toContain(`\nmodel: ${model}\n`);
  });

  it.each(["gpt-6-luna", "opus\nx: y", "claude-x\ntools: Bash", 7])("a saved value that is not a Claude model (%j) gives the default and adds no line of its own", async (model) => {
    const text = await editorFile({ componentEditorModel: model });
    expect(text).toContain("\nmodel: sonnet\n");
    expect(text).not.toMatch(/^x: y$/m);
    expect(text).not.toMatch(/^tools: Bash$/m);
  });
});
