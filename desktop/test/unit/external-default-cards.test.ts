import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Core } from "../../src/core/server";
import { folderHash, OFFICIAL } from "../../src/core/plugins/catalog";
import { OLDER_PREVIEW_ABOUTS, OLDER_PREVIEW_TEMPLATES } from "../../src/core/components/builtins";
import { tempDir } from "../helpers";

const cards = "botling.cards";
const preview = "網頁預覽卡片";
const source = `https://github.com/${OFFICIAL.owner}/${OFFICIAL.repo}/tree/${"a".repeat(40)}/${cards}`;

const defaultTemplate = "<p>Installed default preview</p>";

function fixture(installedFrom: string, edited = false) {
  const dataDir = tempDir("external-default-cards");
  const plugins = join(dataDir, "plugins");
  const folder = join(plugins, cards);
  function writeCard(plugin: string, template: string, about = "custom") {
    const path = join(plugins, plugin, "components", preview);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "template.html"), template);
    writeFileSync(join(path, "about.md"), about);
    return path;
  }
  writeCard(cards, defaultTemplate, "Installed preview");
  writeFileSync(join(folder, "package.json"), JSON.stringify({
    name: cards, version: "1.0.0", engines: { ccb: "^2.0.0" },
    ccb: { kernel: 1, provides: { services: [], slots: [] }, requires: { services: [] },
      uses: { services: [] }, contributes: { components: "components" } },
  }));
  writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({
    installed: { [cards]: installedFrom }, revisions: { [cards]: folderHash(folder) },
  }));
  if (edited) writeFileSync(join(folder, "components", preview, "about.md"), "edited");
  const open = () => new Core({ dataDir, deferStartup: true, importFrom: null, emit() {},
    headConfig() { throw Error("offline"); }, routineTickMs: 0, componentScanMs: 0, watchMs: 0, waitingScanMs: 0, quitTidyMs: 0,
    plugins: { node: null, hostScript: "", sealer: null, builtIns: null },
  });
  return { open, writeCard, folder };
}

it("keeps official defaults behind custom cards and follows the plugin lifecycle across restart", async () => {
  const { open, writeCard, folder } = fixture(source);
  writeCard("ccb-components", OLDER_PREVIEW_TEMPLATES[0]!, OLDER_PREVIEW_ABOUTS[0]!);
  const peer = writeCard("zz-custom", "peer");
  let core = open();
  try {
    expect(core.componentInfos()[preview]?.template).toBe("peer");
    const own = writeCard("ccb-components", "mine");
    core.scanComponents();
    expect(core.componentInfos()[preview]?.template).toBe("mine");
    rmSync(own, { recursive: true });
    rmSync(peer, { recursive: true });
    core.scanComponents();
    expect(core.componentInfos()[preview]?.template).toBe(defaultTemplate);
    await core.plugins.start();
    core.plugins.setEnabled(cards, false);
    expect(core.componentInfos()[preview]).toBeUndefined();
    await core.shutdown();
    core = open();
    expect(core.componentInfos()[preview]).toBeUndefined();
    await core.plugins.start();
    core.plugins.setEnabled(cards, true);
    expect(core.componentInfos()[preview]?.template).toBe(defaultTemplate);
    rmSync(folder, { recursive: true });
    core.plugins.registry.noteRemoved(cards);
    expect(core.componentInfos()[preview]).toBeUndefined();
  } finally { await core.shutdown(); }
});

it.each([[false, "local"], [true, source]] as const)(
  "retains ordinary folder discovery for a same-name copy (edited %s, from %s)", async (edited, from) => {
    const { open, writeCard } = fixture(from, edited);
    writeCard("zz-custom", "peer");
    const core = open();
    try {
      await core.plugins.start();
      core.plugins.setEnabled(cards, false);
      expect(core.componentInfos()[preview]?.template).toBe(defaultTemplate);
    } finally { await core.shutdown(); }
  },
);
