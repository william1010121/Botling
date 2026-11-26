import { describe, expect, it } from "vitest";
import { activate as latex } from "../../desktop/builtin-plugins/ccb-latex/src/web";
import { messageElement } from "../src/messages";
import { createPluginHost, message, spec } from "../test/helpers/plugin-host";

describe("plugin host", () => {
  it("ccb-latex typesets bot replies and your own messages, and stops when unloaded", async () => {
    let redraws = 0;
    const { host } = createPluginHost(() => { redraws += 1; });
    await host.sync([spec("ccb-latex")], async () => latex);
    expect(redraws).toBe(1);
    expect(messageElement(message({ text: "See $x^2$" }), {}).querySelector(".katex")).not.toBeNull();
    expect(messageElement(message({ role: "user", text: "Mine $y$" }), {}).querySelector(".user-bubble .katex")).not.toBeNull();

    await host.sync([], async () => latex);
    expect(host.isLoaded("ccb-latex")).toBe(false);
    expect(redraws).toBe(2);
    expect(messageElement(message({ text: "See $x^2$" }), {}).querySelector(".katex")).toBeNull();
  });
});
