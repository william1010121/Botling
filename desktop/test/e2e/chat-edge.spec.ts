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
    const navigation = { type: "openChat", botID: "destination", messageID: "source" };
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
    const command = { type: "componentCommand", messageID: "m1", index: 1, command: "show", folder: "/work", detail: "more", force: true };
    const actions = [navigation, command];
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual(actions);
    await expect(refresh).toBeDisabled();
    await page.evaluate(() => { window.edgeFixture.preview("first", 1); window.edgeFixture.state("first", false); });
    await refresh.click();
    await page.evaluate(() => window.edgeFixture.state("first", true, "changed"));
    await refresh.click();
    await edge.focus();
    await page.evaluate(() => window.edgeFixture.state("second"));
    await expect(page.locator("input")).toBeFocused();
    await refresh.click();
    await page.evaluate(() => window.edgeFixture.state("first"));
    await refresh.click();
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual(actions);
    await page.evaluate(() => { window.edgeFixture.preview("first", 1); window.edgeFixture.unload(); });
    await refresh.click();
    await expect(edge).toHaveCount(0);
    expect(await page.evaluate(() => window.edgeFixture.removed())).toBe(3);
    await page.evaluate(() => window.edgeFixture.load());
    await expect(edge).toHaveCount(1);
    expect(await page.evaluate(() => window.edgeFixture.actions())).toEqual(actions);
  } finally { await page.close(); }
});
