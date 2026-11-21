// Invariant 4 (codex-invariant-review-5e1d656.md):
// Which components are built in, and where they go, is decided by the `Built-in: yes` / `Built-in order:` tag of the
// winning about.md and nothing else: one projection (`componentRoles`) is read by `componentKnowledgeFor`,
// `app_component_usage`, and the UI lists. Taking the tag off takes the component out of all of them (no name is kept in the app).
import { describe, expect, it } from "vitest";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import type { Bot } from "../../src/core/bot";
import { saveProjectRow } from "../../src/core/projects";
import { ComponentLibrary, componentKnowledgeFor, componentRoles } from "../../src/core/components/library";
import { BotCards } from "../../src/core/bot/cards";
import { tempDir } from "../helpers";
import { writeLibrary } from "../fixtures/components";

const FLUX = "6AC64E3A-C7D7-4000-8000-000000000002";
let tick = 0;

function rig(extra: Record<string, string>) {
  const dir = tempDir("builtin-roles");
  const folder = tempDir("builtin-roles-flux");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  writeLibrary(dir);
  const root = join(dir, "plugins", "ccb-components", "components");
  const put = (name: string, about: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "template.html"), "<div></div>");
    const file = join(root, name, "about.md");
    writeFileSync(file, about);
    const at = new Date(Date.now() + ++tick * 5_000);
    utimesSync(file, at, at);
  };
  for (const [name, about] of Object.entries(extra)) put(name, about);
  writeFileSync(join(dir, "settings.json"), JSON.stringify({}));
  saveProjectRow(dir, { id: FLUX, name: "flux", folder, avatar: "cloud" });
  const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  const flux = ((core as unknown as { bots: Map<string, Bot> }).bots.get(FLUX)!) as unknown as { cards: any; workers: any; setComponentList(names: string[]): void };
  flux.setComponentList(["status"]);
  const library: ComponentLibrary = flux.cards.context.library;
  const retag = (name: string, about: string) => { put(name, about); expect(library.rescan()).toBe(true); };
  return { core, flux, library, retag };
}

const ABOUT = (title: string, tag: string) => `${title}.\n${tag}\nData: {}`;

describe("one projection of the tag (componentRoles)", () => {
  it("lists the tagged components placed by order then name, leaves out a pin-only one and the choices protocol, and ranks the rest after them", () => {
    const roles = componentRoles({ names: ["plain", "bbb", "aaa", "choices", "pin"], pinOnly: (name) => name === "pin", builtInNames: () => ["bbb", "aaa", "choices", "pin"] });
    expect(roles.builtIn).toEqual(["bbb", "aaa"]);
    expect(roles.usable).toEqual(["plain", "bbb", "aaa"]);
    expect(roles.order(["plain", "aaa", "bbb"])).toEqual(["bbb", "aaa", "plain"]);
    expect(roles.isBuiltIn("plain")).toBe(false);
  });
});

describe("the tag alone decides: knowledge, usage and UI read the same projection", () => {
  it("two arbitrary components: tagged they are built in everywhere, in the placed order; reverse the order and every reader follows; untag one and it is gone from every reader", async () => {
    const { core, flux, library, retag } = rig({
      alpha: ABOUT("Alpha card", "Built-in: yes\nBuilt-in order: 1"), omega: ABOUT("Omega card", "Built-in: yes\nBuilt-in order: 2"), plain: ABOUT("Plain card", ""),
    });
    try {
      flux.setComponentList([]);
      const readers = () => {
        const head = componentKnowledgeFor(library, flux.cards.ownComponents()).own.map((entry) => entry.name);
        const menu = flux.cards.noteComponents().components.map((entry: { name: string }) => entry.name);
        const offered = flux.cards.cardLibrary().offered as string[];
        const usage = (name: string) => flux.workers.componentUsage({ name }, "coordinator").yours as boolean;
        return { head, menu, offered, usage };
      };
      let now = readers();
      expect(now.head).toEqual(["alpha", "omega"]);
      expect(now.menu.slice(0, 2)).toEqual(["alpha", "omega"]);
      expect(now.offered).toEqual(expect.arrayContaining(["alpha", "omega"]));
      expect([now.usage("alpha"), now.usage("omega"), now.usage("plain")]).toEqual([true, true, false]);

      // Reverse the placing: every reader follows at once.
      retag("alpha", ABOUT("Alpha card", "Built-in: yes\nBuilt-in order: 9"));
      now = readers();
      expect(now.head).toEqual(["omega", "alpha"]);
      expect(now.menu.slice(0, 2)).toEqual(["omega", "alpha"]);

      // Take the tag off omega: not built in for knowledge, usage or offered; alpha stays.
      retag("omega", ABOUT("Omega card", ""));
      now = readers();
      expect(now.head).toEqual(["alpha"]);
      expect(now.menu[0]).toBe("alpha");
      expect(now.offered).not.toContain("omega");
      expect([now.usage("alpha"), now.usage("omega")]).toEqual([true, false]);
      expect(flux.workers.componentUsage({ name: "omega" }, "coordinator").note).toContain("Not on your list yet");
    } finally { await core.shutdown(); }
  });

  it("no name is kept in the app: the shipped inline blocks and the preview card are built in only while their about.md carries the tag", async () => {
    const { core, flux, library, retag } = rig({
      "inline-chart": ABOUT("Inline chart", "Built-in: yes"), "inline-report-block": ABOUT("Inline report block", "Built-in: yes"), "網頁預覽卡片": ABOUT("Preview card", "Built-in: yes"),
    });
    try {
      const yours = (name: string) => flux.workers.componentUsage({ name }, "coordinator").yours as boolean;
      const head = () => componentKnowledgeFor(library, flux.cards.ownComponents()).own.map((entry) => entry.name);
      expect(head().sort()).toEqual(["inline-chart", "inline-report-block", "status", "網頁預覽卡片"].sort());
      expect(["inline-chart", "inline-report-block", "網頁預覽卡片"].map(yours)).toEqual([true, true, true]);
      for (const name of ["inline-chart", "inline-report-block", "網頁預覽卡片"]) retag(name, ABOUT(name, ""));
      expect(head()).toEqual(["status"]);
      expect(["inline-chart", "inline-report-block", "網頁預覽卡片"].map(yours)).toEqual([false, false, false]);
      expect(componentKnowledgeFor(library, []).own).toEqual([]);
      expect(flux.cards.cardLibrary().offered).not.toContain("網頁預覽卡片");
    } finally { await core.shutdown(); }
  });

  it("a new bot's first list is not seeded with an untagged preview card (only what it drew)", async () => {
    const { core, flux } = rig({ "網頁預覽卡片": ABOUT("Preview card", "") });
    try {
      flux.cards.componentList = null;
      flux.cards.giveFirstComponents();
      expect(flux.cards.componentList).not.toContain("網頁預覽卡片");
    } finally { await core.shutdown(); }
  });
});

describe("what the lists leave out, and empty-show notes", () => {
  it("the Note's / menu offers no pin-only component, listed or not; a plain one on the list is offered", async () => {
    const { core, flux } = rig({ pinned: "A pin.\nPin only: yes\nCommand: echo hi\n", shown: ABOUT("Shown card", "") });
    try {
      flux.setComponentList(["status", "pinned", "shown"]);
      const menu = flux.cards.noteComponents().components as { name: string; offered: boolean }[];
      expect(menu.find((entry) => entry.name === "pinned")).toMatchObject({ offered: false });
      expect(menu.find((entry) => entry.name === "shown")).toMatchObject({ offered: true });
      // A bot with no list offers the whole library except the pin-only one.
      flux.cards.componentList = null;
      expect(flux.cards.noteComponents().components.find((entry: { name: string }) => entry.name === "pinned")).toMatchObject({ offered: false });
      expect(flux.cards.cardLibrary().offered).not.toContain("pinned");
    } finally { await core.shutdown(); }
  });

  it("a reply's empty <show> of the app's own cards (choices, the preview card) is no mistake to tell; an empty one of a component is", () => {
    const library = new ComponentLibrary(() => []);
    (library as any).names = ["status", "網頁預覽卡片", "choices"];
    const user = (date: number) => ({ id: `u${date}`, role: "user", text: "hi", date });
    const reply = { id: "b1", role: "bot", text: "x", date: 5, displays: ["status", "網頁預覽卡片", "choices"].map((name) => ({ name, data: "null" })) };
    const records: any[] = [user(1), reply, user(9)];
    const owner: any = { profile: { folder: "/nowhere", id: "bot-1" }, engine: "claude", readOnly: false, store: { saveSetting() {}, directory: "/nowhere" } };
    const bot = new BotCards({ readOnly: false, records, updated() {} } as any, { options: { components: { library } }, id: "bot-1", owner, peers: [], store: owner.store } as any);
    const notes = bot.componentNotes(records[2]).join("\n");
    expect(notes).toContain('<show name="status"></show>');
    expect(notes).not.toContain("網頁預覽卡片");
    expect(notes).not.toContain('<show name="choices">');
  });
});

describe("choices stays the core's own protocol", () => {
  it("app_component_usage says yours for choices whatever the tag says, and no tag lists it", async () => {
    const { core, flux, library } = rig({ choices: ABOUT("Choices", ""), other: ABOUT("Other card", "") });
    try {
      expect(flux.workers.componentUsage({ name: "choices" }, "coordinator")).toMatchObject({ yours: true });
      expect(flux.workers.componentUsage({ name: "other" }, "coordinator")).toMatchObject({ yours: false });
      expect(componentRoles(library).builtIn).not.toContain("choices");
    } finally { await core.shutdown(); }
  });
});
