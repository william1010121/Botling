// After a restart the saved Settings → Appearance → App look (and the saved shortcuts and report look) must be
// applied. main read them with `settings.get` before it had started the core, so the CoreClient answered
// core_unavailable, the read was dropped and the app always came back dark, whatever was saved.
import { expect, it } from "vitest";
import { ServerClient as CoreClient } from "../../src/main-v3/server-client";

it("a core that is not started yet cannot answer settings.get", async () => {
  const core = new CoreClient({ script: "/nowhere/core/main.cjs", env: {}, onEvent: () => {}, audit: () => {} });
  await expect(core.call({ type: "settings.get" })).rejects.toThrow(/core_unavailable/);
});
