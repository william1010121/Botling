// Phase 4b in the real app: New bot (the form, the bot set up and shown), a bot's subagents in its
// status card beside the left column (opened by hovering its row: open one; settled into the right
// panel's Settled, brought back), Results / "Just done"
// (opened by main, only links of that chat), the right panel folded into its strip (icons with
// counts, a section beside the strip, kept in settings.json), and removing a bot (its folder stays). Screenshots go to
// desktop/.tmp/screens/.
import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { desktop, tempDir } from "../helpers";
import { launch, MAIN, newMenu, pinRightPanel, post, say } from "./launch";

const screens = join(desktop, ".tmp", "screens");
const shot = async (page: import("@playwright/test").Page, name: string) => {
  mkdirSync(screens, { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(screens, `${name}.png`) });
};

test("New bot, subagent rows and Settled, Results, the folded strip, removing a bot", async () => {
  const dataDir = tempDir("e2e-4b");
  const { app, page, chat } = await launch({ dataDir });
  try {
    await page.setViewportSize({ width: 1280, height: 820 });
    // Compact chrome: the right panel is pinned from the bot card ("Pin as right panel"); the checks below read it.
    await pinRightPanel(page);
    // New bot: the form under the column ("+ New ▾" → New bot), Create only with a name and a job.
    await newMenu(page, "New bot");
    const form = page.getByRole("form", { name: "New bot" });
    await expect(form.getByRole("button", { name: "Create" })).toBeDisabled();
    await form.getByRole("textbox", { name: "Name" }).fill("Morning news");
    await form.getByRole("textbox", { name: "Its job" }).fill("Every day at 08:00, the top 5 tech stories");
    await form.getByRole("button", { name: "Create" }).click();
    await expect(form).toHaveCount(0);
    const row = page.locator(".bot-row", { hasText: "Morning news" });
    await expect(row).toHaveClass(/selected/);
    // It was handed its job and answered (the fake: "On it.").
    await expect(chat.locator(".row.bot[data-id]").last()).toContainText("On it.");
    const botId = await row.getAttribute("data-bot");
    expect(JSON.parse(readFileSync(join(dataDir, "core", "projects.json"), "utf8"))).toEqual([expect.objectContaining({ id: botId, name: "Morning news", job: "Every day at 08:00, the top 5 tech stories" })]);

    // A subagent of the main bot: listed under the main bot's row, finished and not yet opened (the blue dot).
    const mainRow = page.locator(`.bot-row[data-bot="${MAIN}"]`);
    await mainRow.click();
    await say(chat, "/agent");
    const sub = page.locator(`.rail-wk[data-bot="${MAIN}"] .rail-wk-row`);
    await expect(sub).toHaveCount(1);
    await expect(sub.locator(".rail-wk-name")).toHaveText("Research the API");
    await expect(sub).not.toHaveClass(/running/);
    await expect(sub).toHaveClass(/unread/);
    const subId = await sub.getAttribute("data-worker");
    // Opening it shows its own conversation in the chat's place.
    await sub.click();
    await expect(chat.locator("#subagent-bar")).toBeVisible();
    await expect(mainRow).not.toHaveClass(/selected/);
    // Results: a link the main bot hands over is listed; main opens it (only this chat's links).
    await page.locator(`.bot-row[data-bot="${MAIN}"]`).click();
    await say(chat, "/say Here it is: [Weekly report](https://example.com/report) and [Notes](https://example.com/notes)");
    const results = page.locator(".results-section");
    // Its finished tasks are in the task list's Done group, so the links are "Results" (1.x: "Just done" only without them).
    await expect(page.locator('.task-group[data-group="done"] h3')).toHaveText("Done");
    await expect(results.locator("h3")).toHaveText("Results");
    await expect(results.locator(".result-row")).toHaveText(["Weekly report", "Notes"]);
    await results.locator(".result-row", { hasText: "Weekly report" }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as any).__botlingOpenedResults.slice())).toEqual(["https://example.com/report"]);
    // The main bot's subagent row in the column and its "Just done" (looked at).
    await shot(page, "phase4b-rows");
    // Opened and moved away from, it left the list; settling (the core's request) puts it in Settled in the right panel.
    await expect(sub).toHaveCount(0);
    expect(await post(page, { v: 10, id: "settle", cmd: { type: "subagent.settle", botId: MAIN, subagentId: subId, settled: true } })).toMatchObject({ ok: true });
    const settled = page.locator(".settled-section .settled-row");
    await expect(settled).toHaveCount(1);
    await expect(settled.locator(".settled-title")).toHaveText("Research the API");
    // The column with the new bot, the Results and Settled sections (looked at).
    await newMenu(page, "New bot");
    await page.getByRole("form", { name: "New bot" }).getByRole("textbox", { name: "Name" }).fill("Reading coach");
    await shot(page, "phase4b-panel");
    await page.getByRole("form", { name: "New bot" }).getByRole("button", { name: "Cancel" }).click();
    await settled.locator(".settled-back").click();
    // Brought back from Settled, it is listed under the main bot again (for 10 minutes).
    await expect(sub).toHaveCount(1);
    await expect(page.locator(".settled-section")).toHaveCount(0);

    // The right panel folded (the button at the top right): the face, the Results icon with its count.
    await page.getByRole("button", { name: "Hide right panel" }).click();
    const strip = page.locator(".right-strip");
    await expect(strip).toBeVisible();
    await expect(page.locator(".detail-panel")).toHaveCount(0);
    const resultsIcon = strip.locator('.strip-icon[data-section="results"]');
    await expect(resultsIcon.locator(".strip-badge")).toHaveText("2");
    await resultsIcon.click();
    const flyout = strip.locator(".strip-flyout");
    await expect(flyout).toContainText("Just done");
    await expect(flyout.locator(".result-row")).toHaveText(["Weekly report", "Notes"]);
    await strip.locator(".strip-face").hover();
    await expect(strip.locator(".strip-tip")).toContainText("Main bot");
    await shot(page, "phase4b-strip");
    await page.keyboard.press("Escape");
    await expect(flyout).toHaveCount(0);
    await expect.poll(() => JSON.parse(readFileSync(join(dataDir, "core", "settings.json"), "utf8")).rightPanelCollapsed).toBe(true);
    await page.getByRole("button", { name: "Show right panel" }).click();
    await expect(page.locator(".detail-panel")).toBeVisible();

    // Removing a bot: its menu, a confirmation, then it is gone; its folder stays.
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove bot…" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText('Remove "Morning news"?');
    await expect(dialog).toContainText(`Its notes stay in ${join(dataDir, "core", "bots", botId!)}.`);
    await dialog.getByRole("button", { name: "Remove bot" }).click();
    await expect(row).toHaveCount(0);
    await expect(page.locator(`.bot-row[data-bot="${MAIN}"]`)).toHaveClass(/selected/);
    await expect(chat.locator(".row.notice").last()).toContainText('Removed the bot "Morning news".');
    expect(existsSync(join(dataDir, "core", "bots", botId!, ".bot"))).toBe(true);
    // The main bot has no menu.
    await page.locator(`.bot-row[data-bot="${MAIN}"]`).click({ button: "right" });
    await expect(page.getByRole("menuitem")).toHaveCount(0);
  } finally {
    await app.close();
  }
});
