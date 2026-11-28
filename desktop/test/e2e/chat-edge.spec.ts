import { chromium, expect, test, type Browser } from "@playwright/test";
import { build } from "esbuild";
import { join } from "node:path";
import { desktop } from "../helpers";
import type {} from "../fixtures/chat-edge";

let browser: Browser;
let script: string;
test.beforeAll(async () => {
  script = (await build({ entryPoints: [join(desktop, "test/fixtures/chat-edge.ts")], bundle: true, write: false, format: "iife" })).outputFiles[0].text;
  browser = await chromium.launch({ executablePath: process.env.BOTLING_TEST_CHROMIUM_EXECUTABLE });
});
test.afterAll(async () => { await browser?.close(); });

test("external chat edge and source preview retain their place and accept only current, user-initiated actions", async () => {
  const page = await browser.newPage();
  try {
    await page.route("https://chat.test/", route => route.fulfill({ contentType: "text/html", body:
      '<div id="top-area"></div><main id="messages"></main><div id="pin-area"></div><input>' }));
    await page.goto("https://chat.test/");
    await page.addScriptTag({ content: script });
    await page.evaluate(async () => { await window.edgeFixture.load(); window.edgeFixture.state("first"); });
    const edge = page.locator("#top-area button");
    await expect(edge).toHaveText('{"botId":"first","data":{"count":2},"lang":"en"}');
    await edge.focus();
    await page.evaluate(() => window.edgeFixture.state("first"));
    await expect(edge).toBeFocused();
    await edge.evaluate(el => (el as HTMLButtonElement).click());
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual([]);
    await edge.click();
    const sourceChat = { botId: "first", subagentId: null };
    const navigation = { type: "openChat", sourceChat, botID: "destination", messageID: "source" };
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual([navigation]);
    expect(await page.evaluate(() => [
      window.edgeFixture.preview("wrong", 1), window.edgeFixture.preview("first", -1),
      window.edgeFixture.preview("first", 0), window.edgeFixture.preview("first", 2),
      window.edgeFixture.preview("first", 1, false), window.edgeFixture.preview("first", 1),
    ])).toEqual([false, false, false, false, true, true]);
    const refresh = page.locator("#messages button.command-refresh").last();
    await expect(page.locator("#messages iframe")).toHaveCount(2);
    await refresh.evaluate(el => (el as HTMLButtonElement).click());
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual([navigation]);
    await refresh.click();
    const command = { type: "componentCommand", previewRequest: expect.any(String), sourceChat, messageID: "m1", index: 1, command: "show", folder: "/work", detail: "more", force: true };
    const actions = [navigation, command];
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual(actions);
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => window.edgeFixture.preview("first", 1));
    const controls = page.locator("#messages button.command-refresh");
    await expect(controls.nth(1)).toBeDisabled();
    await page.evaluate(() => window.edgeFixture.settle());
    await expect(controls.nth(0)).toBeEnabled();
    await expect(controls.nth(1)).toBeEnabled();
    await page.evaluate(() => {
      window.edgeFixture.state("first", true, "show", { status: "running" });
      window.edgeFixture.preview("first", 1);
    });
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => window.edgeFixture.state("first", true, "show", { status: "done" }));
    await expect(refresh).toBeEnabled();
    expect(await page.locator("#messages iframe").first().getAttribute("aria-label")).toBe("chart");
    expect(await page.locator("#messages iframe").first().getAttribute("srcdoc")).toContain("fixture card");
    expect(await page.locator("#messages iframe").first().evaluate(f => (f as HTMLIFrameElement & { ccbData: string }).ccbData)).toBe('{"output":42}');
    await page.evaluate(() => window.edgeFixture.state("first", false));
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => window.edgeFixture.state("first", true, "changed"));
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => window.edgeFixture.state("first", true, "show", { id: "replaced" }));
    await expect(refresh).toBeDisabled();
    for (const replacement of [{ name: "other" }, { folder: "/other" }, { detail: "other detail" }]) {
      await page.evaluate(change => {
        window.edgeFixture.state("first", true, "show", change);
        window.edgeFixture.preview("first", 1);
      }, replacement);
      await expect(refresh).toBeEnabled();
      await expect(controls.nth(2)).toBeDisabled();
    }
    await page.evaluate(() => {
      window.edgeFixture.state("first", true, "show", { id: undefined });
      window.edgeFixture.preview("first", 1);
    });
    await expect(refresh).toBeEnabled();
    await page.evaluate(() => window.edgeFixture.state("first", true, "show", { id: undefined, data: "99" }));
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => window.edgeFixture.addOther());
    await expect(page.locator("#top-area > div")).toHaveCount(2);
    await page.evaluate(() => window.edgeFixture.removeOther());
    await expect(page.locator("#top-area > div")).toHaveCount(1);
    await edge.focus();
    await page.evaluate(() => window.edgeFixture.state("first", true, "show", {}, "worker"));
    await expect(page.locator("input")).toBeFocused();
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => window.edgeFixture.state("second"));
    await page.evaluate(() => window.edgeFixture.state("first"));
    await expect(refresh).toBeDisabled();
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual(actions);
    await page.evaluate(() => { window.edgeFixture.preview("first", 1); window.edgeFixture.unload(); });
    await expect(refresh).toBeDisabled();
    await expect(edge).toHaveCount(0);
    expect(await page.evaluate(() => window.edgeFixture.removed())).toBe(4);
    await page.evaluate(() => window.edgeFixture.load());
    await expect(edge).toHaveCount(1);
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual(actions);
    await page.evaluate(async () => { window.edgeFixture.preview("first", 1); await window.edgeFixture.transport(false); });
    await refresh.click();
    await expect(refresh).toBeEnabled();
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual(actions);
    await page.evaluate(() => window.edgeFixture.transport(true));
    await refresh.click();
    await expect(refresh).toBeDisabled();
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual([...actions, command]);
  } finally { await page.close(); }
});
