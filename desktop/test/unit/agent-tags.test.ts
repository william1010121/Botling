// The owner's tags: <agent-message to="id">words</agent-message> and <agent-stop to="id"/>; each leaves the reply, and none
// flashes in the bubble while the reply streams. The retired <sub-bot> and <remove-sub-bot> tags (sub bots were removed
// 2026-12-18) still leave the reply and are answered with one chat line and one note, never silence (plan §6.5, CS-22).
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseReply } from "../../src/core/reply";
import { streamingText } from "../../src/core/bot";
import { Core } from "../../src/core/server";
import { saveProjectRow } from "../../src/core/projects";
import { subBotTagRetired } from "../../src/core/prompt-arch/notes";
import { tempDir } from "../helpers";

describe("agent tags", () => {
  it("parses a follow-up and a stop into requests and takes them out of the reply", () => {
    const parsed = parseReply('Asked it to check v2.\n<agent-message to="ag-0123456789abcdef01234567">Also check v2 of the API.</agent-message>\n<agent-stop to=\'task-9\'/>');
    expect(parsed.body.trim()).toBe("Asked it to check v2.");
    expect(parsed.requests).toEqual([
      { kind: "agentMessage", to: "ag-0123456789abcdef01234567", text: "Also check v2 of the API." },
      { kind: "agentStop", to: "task-9" },
    ]);
  });

  it("ignores a tag with no target or no words, and tags inside code", () => {
    expect(parseReply('<agent-message to="">x</agent-message>').requests).toEqual([]);
    expect(parseReply("`<agent-stop to=\"a\"/>`").requests).toEqual([]);
  });

  it("still takes the retired <sub-bot> and <remove-sub-bot> tags out of the reply, each one a request (none dropped)", () => {
    const parsed = parseReply('Moved to Client.\n<sub-bot name="Client" subagents="task-1, task-2">Finish the client.</sub-bot>');
    expect(parsed.body.trim()).toBe("Moved to Client.");
    expect(parsed.requests).toEqual([{ kind: "subBot", name: "Client", task: "Finish the client." }]);
    expect(parseReply('<sub-bot name="Client" subagent="task-1"/>').requests).toEqual([{ kind: "subBot", name: "Client" }]);
    expect(parseReply('<sub-bot name="">\n\n  no name\nmore</sub-bot>').requests).toEqual([{ kind: "subBot", name: "", task: "no name" }]);
    expect(parseReply('<remove-sub-bot name="Old"/>').requests).toEqual([{ kind: "removeSubBot", name: "Old" }]);
    expect(parseReply('`<sub-bot name="A"/>`').requests).toEqual([]);
  });

  it("hides them while the reply streams", () => {
    expect(streamingText('Sending.\n<agent-message to="ag-1">Also che')).toBe("Sending.");
    expect(streamingText('Stopping.\n<agent-stop to="ag-1"/>')).toBe("Stopping.");
    expect(streamingText('Stopping.\n<agent-stop to="ag')).toBe("Stopping.");
  });

});

describe("the retired sub-bot tags", () => {
  const PROJECT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
  const cores: Core[] = [];
  afterEach(async () => { vi.restoreAllMocks(); for (const core of cores.splice(0)) await core.shutdown(); });
  function fixture() {
    const dir = tempDir("retired-tags"), folder = tempDir("retired-tags-project");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    saveProjectRow(dir, { id: PROJECT, name: "shop", folder, avatar: "triangle" });
    const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
      routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    cores.push(core);
    const bot = core.bot(PROJECT);
    const notices: string[] = [], notes: string[] = [];
    vi.spyOn(bot, "appNotice").mockImplementation((text: string) => { notices.push(text); return "n"; });
    vi.spyOn(bot, "queueNote").mockImplementation((note: string) => { notes.push(note); });
    const profilesBefore = core.profiles.length;
    const reply = (text: string) => (core as unknown as { projectRequests(bot: unknown, requests: unknown[]): unknown[] }).projectRequests(bot, parseReply(text).requests);
    return { core, bot, notices, notes, reply, profilesBefore };
  }

  it("a reply with both tags (twice) gets one chat line and one note naming them and the task, makes and closes nothing, and passes nothing on", async () => {
    const h = fixture();
    const left = h.reply('Moved.\n<sub-bot name="A" subagent="t1"/>\n<sub-bot name="B">Fix the login page\nthen test it</sub-bot>\n<remove-sub-bot name="Old"/>');
    expect(left).toEqual([]);
    await vi.waitFor(() => expect(h.notices).toHaveLength(1));
    expect(h.notices[0]).toBe("Sub bots were removed from Botling, so the <sub-bot> and <remove-sub-bot> tags (“Fix the login page”) did nothing. Start a worker for that work instead.");
    expect(h.notes).toEqual([subBotTagRetired("<sub-bot> and <remove-sub-bot> tags (“Fix the login page”)")]);
    expect(h.notes[0]).toMatch(/^\(App: Sub bots were removed from Botling.*start a worker instead\.\)$/);
    expect(h.core.profiles).toHaveLength(h.profilesBefore);
  });

  it("one <remove-sub-bot> alone is answered the same way", async () => {
    const h = fixture();
    h.reply('<remove-sub-bot name="Old"/>');
    await vi.waitFor(() => expect(h.notes).toEqual([subBotTagRetired("<remove-sub-bot> tag")]));
    expect(h.notices).toHaveLength(1);
  });
});
