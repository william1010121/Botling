// @vitest-environment jsdom
// Switching tabs answers at once (switch-jank, 2026-11-19). Before, the pressed tab and the page under it changed only when
// `settings.updated` came back: the click went renderer → Electron main's durable outbox (an SQLite FULL commit) → botlingd's
// writer batch (100–800 ms when busy, botlingd.log) → settings.json → the event, and only then did the tab move. Now the pick
// shows in the click's own render; settings.set only remembers it. An echo of an older pick never flips the tab back, a
// refused pick goes back to what main remembers (and says why), and a change from elsewhere still shows when none is ours.
import { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { STORAGE_TAB } from "../../src/renderer/main-tabs";
import { drawPage, NOTE_TAB, SITE, type Page, type PageOptions } from "../main-slot-harness";

const pages: Page[] = [];
afterEach(async () => { for (const page of pages.splice(0)) await page.close(); });
async function open(options: PageOptions = {}): Promise<Page> {
  const page = await drawPage(options);
  pages.push(page);
  return page;
}
const pressed = (page: Page) => { const one = page.host.querySelector('.board-switch button[aria-pressed="true"]'); return one ? one.getAttribute("data-tab") ?? "chat" : null; };
const asks = (page: Page) => page.requests.filter((request) => request.type === "settings.set" && (request as { change?: { key?: string } }).change?.key === "mainTab");
const click = (page: Page, tab: string | null) => act(async () => {
  page.host.querySelector<HTMLButtonElement>(tab ? `.board-switch button[data-tab="${tab}"]` : ".board-switch button:not([data-tab])")!.click();
});
const noteFrame = (page: Page) => page.host.querySelector('.main-tab[data-plugin="botling.note"]');

describe("main tab switch", () => {
  it("shows the picked tab in the click's own render, before main has remembered it, and keeps the same tab page when the echo comes", async () => {
    const page = await open({});
    expect(pressed(page)).toBe("chat");
    await click(page, NOTE_TAB);
    // No settings.updated yet: the stub client answers settings.set and nothing changes the settings.
    expect(pressed(page)).toBe(NOTE_TAB);
    const frame = noteFrame(page);
    expect(frame).not.toBeNull();
    expect(asks(page)).toEqual([{ type: "settings.set", change: { key: "mainTab", value: { botId: SITE, tab: NOTE_TAB } } }]);
    await page.update({ mainTabs: { [SITE]: NOTE_TAB } });
    expect(pressed(page)).toBe(NOTE_TAB);
    // The tab page was not drawn again (no reload, no flash).
    expect(noteFrame(page)).toBe(frame);
  });

  it("goes back to Chat at once too, and Storage", async () => {
    const page = await open({ mainTabs: { [SITE]: NOTE_TAB } });
    expect(pressed(page)).toBe(NOTE_TAB);
    await click(page, null);
    expect(pressed(page)).toBe("chat");
    expect(noteFrame(page)).toBeNull();
    await click(page, STORAGE_TAB);
    expect(pressed(page)).toBe(STORAGE_TAB);
    expect(asks(page).map((ask) => (ask.change as { value: { tab: string | null } }).value.tab)).toEqual([null, STORAGE_TAB]);
  });

  it("an echo of an older pick does not flip the tab back; the echo of the newest one leaves it where it is", async () => {
    const page = await open({});
    await click(page, NOTE_TAB);
    await click(page, null);
    expect(pressed(page)).toBe("chat");
    // Note's settings.updated arrives after Chat was picked.
    await page.update({ mainTabs: { [SITE]: NOTE_TAB } });
    expect(pressed(page)).toBe("chat");
    // Then Chat's.
    await page.update({ mainTabs: {} });
    expect(pressed(page)).toBe("chat");
    // With nothing of ours on its way, a change from elsewhere (another window, a plugin) shows.
    await page.update({ mainTabs: { [SITE]: STORAGE_TAB } });
    expect(pressed(page)).toBe(STORAGE_TAB);
  });

  it("an unrelated settings.updated that still holds the old tab is not the echo of a pick that goes back to it", async () => {
    const page = await open({});
    await click(page, NOTE_TAB);
    await click(page, null);
    expect(pressed(page)).toBe("chat");
    // Another setting changed (a new mainTabs object, Chat still remembered): it must not drop the two picks on its way.
    await page.update({ mainTabs: {} });
    expect(pressed(page)).toBe("chat");
    // Then the echoes: Note's must not flip the tab, Chat's leaves it.
    await page.update({ mainTabs: { [SITE]: NOTE_TAB } });
    expect(pressed(page)).toBe("chat");
    await page.update({ mainTabs: {} });
    expect(pressed(page)).toBe("chat");
    await page.update({ mainTabs: { [SITE]: STORAGE_TAB } });
    expect(pressed(page)).toBe(STORAGE_TAB);
  });

  it("the echo of the newest pick also answers the older picks before it, when their own echoes never come", async () => {
    const page = await open({ mainTabs: { [SITE]: STORAGE_TAB } });
    await click(page, NOTE_TAB);
    await click(page, null);
    expect(pressed(page)).toBe("chat");
    // Only Chat's settings.updated arrives (the earlier one was folded into it): the Note pick must not stay behind and show.
    await page.update({ mainTabs: {} });
    expect(pressed(page)).toBe("chat");
    await page.update({ mainTabs: { [SITE]: STORAGE_TAB } });
    expect(pressed(page)).toBe(STORAGE_TAB);
  });

  it("asks once per pick: the tab already shown asks nothing, and going back to what main remembers while a pick is on its way asks again", async () => {
    const page = await open({ mainTabs: { [SITE]: NOTE_TAB } });
    await click(page, NOTE_TAB);
    expect(asks(page)).toHaveLength(0);
    await click(page, null);
    expect(asks(page)).toHaveLength(1);
    await click(page, null);
    expect(asks(page)).toHaveLength(1);
    // Main still remembers Note (Chat's echo has not come): picking Note must still be sent, or main would end on Chat.
    await click(page, NOTE_TAB);
    expect(pressed(page)).toBe(NOTE_TAB);
    expect(asks(page).map((ask) => (ask.change as { value: { tab: string | null } }).value.tab)).toEqual([null, NOTE_TAB]);
  });

  it("a pick main refuses goes back to the remembered tab and says why", async () => {
    const page = await open({ mainTabs: { [SITE]: NOTE_TAB }, failing: ["settings.set"] });
    await click(page, STORAGE_TAB);
    expect(pressed(page)).toBe(NOTE_TAB);
    expect(page.host.querySelector(".banner.bottom")?.textContent).toContain("settings.set failed");
  });
});
