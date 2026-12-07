// @vitest-environment node
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { NOTE_PLUGIN, type NoteEvent } from "../../src/contract/pilot-note";
import { noteProgramMethods } from "../../src/main-v3/v5-note/program";
import { desktopNotes } from "../../src/main-v3/v5-note/storage";

const initial = "# Open\n\n<!-- branch: Choice -->\n<!-- route: A -->\nRoute A\n<!-- route: B -->\nRoute B\n<!-- end branch -->";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "v5-notes-"));
  const changed = vi.fn<(event: NoteEvent) => void>();
  const notes = desktopNotes({ stateDir: root, changed, bots: () => [
    { id: "one", name: "One" }, { id: "child", name: "Child", parentId: "one" }, { id: "other", name: "Other" },
  ] });
  cleanups.push(() => rmSync(root, { force: true, recursive: true }), notes.close);
  const sent = vi.fn(async () => ({ ok: true as const, value: { id: 13 } }));
  const asset = vi.fn(async (id: string, name: string, _type: string, live: () => boolean) =>
    live() && notes.asset(id, name) ? "botling-card://image/example" : null);
  const methods = noteProgramMethods({
    exists: (id) => id === "one",
    bots: () => [{ id: "one", name: "One" }],
    post: sent,
    note: async ({ id, method, input }) => ({ ok: true, value: notes.call(id, method, input) }),
    asset,
  });
  const table = new Map(methods);
  const call = async (method: string, args = {}, plugin = NOTE_PLUGIN, current = () => true) =>
    table.get(method)!.run({ bot: "one", plugin, ...args }, { plugin, current });
  return { root, notes, changed, call, sent, asset };
}

it("shares stable branch and cell IDs across the Note tab and scoped MCP tools", async () => {
  const { notes, call, changed } = fixture();
  const { mtime } = await call("notes.read") as { mtime: number };
  expect(await call("notes.write", { text: initial, base: mtime })).toMatchObject({ saved: true });
  const outline = await call("notes.outline") as { cells: { id: string; rev: number }[]; forks: { id: string }[]; mtime: number };
  expect(outline.forks[0]?.id).toBeTruthy();
  const [cell] = outline.cells;
  const invoke = (tool: string, args: unknown, role: "coordinator" | "worker" = "coordinator", live = () => true) =>
    notes.tools.get("app_note_" + tool)!.invoke(args, { projectId: "one", role }, live);
  expect(invoke("read", { ids: [cell.id] })).toMatchObject({ cells: [{ text: "# Open\n", id: cell.id }] });
  expect(notes.tools.get("app_note_edit")!.roles).toEqual(["coordinator"]);
  expect(() => invoke("edit", { id: cell.id, old_text: "Open", new_text: "Worker" }, "worker")).toThrow();
  expect(() => invoke("edit", { id: cell.id, old_text: "Open", new_text: "Revoked" }, "coordinator", () => false)).toThrow();
  expect(() => invoke("read", { bot: "other" })).toThrow();
  expect(invoke("outline", { bot: "Child" }, "worker")).toMatchObject({ bot: { id: "child" } });
  expect(() => invoke("edit", { bot: "child", id: cell.id, text: "Forbidden" })).toThrow();
  changed.mockClear();
  invoke("edit", { id: cell.id, old_text: "Open", new_text: "Edited" });
  expect(changed).toHaveBeenCalledExactlyOnceWith({ botId: "one", mtime: expect.any(Number) });
  expect(await call("notes.write", { text: initial, base: outline.mtime })).toMatchObject({ saved: false });
  expect(await call("notes.read")).toMatchObject({ text: expect.stringContaining("# Edited") });
  expect(await call("notes.outline")).toMatchObject({ cells: expect.arrayContaining([{ ...cell, rev: cell.rev + 1 }]), forks: outline.forks });
});

it("limits Note calls to the current plugin, existing bot, and Note-only changes", async () => {
  const { call, notes, sent, root, asset } = fixture();
  await expect(call("notes.write", { text: "elsewhere" }, "another.plugin")).rejects.toThrow(/authorized/);
  await expect(call("notes.write", { text: "revoked" }, NOTE_PLUGIN, () => false)).rejects.toThrow(/authorized/);
  await expect(call("notes.write", { bot: "absent", text: "elsewhere" })).rejects.toThrow(/authorized/);
  expect(lstatSync(join(root, "notes"), { throwIfNoEntry: false })).toBeUndefined();
  await expect(call("notes.write", { text: "\u0001".repeat(2_000_000) })).rejects.toThrow(/too large/);
  const png = Buffer.alloc(2_500_000, 0x35);
  const imported = await call("notes.importAsset", { data: png.toString("base64"), name: "fixture.png" }) as { ref: string; url: string };
  expect(imported.url).toBe("botling-card://image/example");
  expect(notes.asset("one", imported.ref.split("/")[1])?.equals(png)).toBe(true);
  expect(await call("notes.assetUrls", { refs: [imported.ref, "note-assets/../../note.db", "__proto__"] }))
    .toEqual(Object.fromEntries([[imported.ref, imported.url], ["note-assets/../../note.db", null], ["__proto__", null]]));
  expect(asset).toHaveBeenCalledTimes(2);
  const command = '<show name="sample" command="false"></show>';
  const cards = await call("notes.cards", { text: command }) as { key: string }[];
  expect(cards).toMatchObject([{ status: "unavailable" }]);
  await expect(call("notes.runCard", { key: cards[0].key, text: command })).rejects.toThrow(/unavailable/);

  await expect(call("bots.send", { text: "ordinary text" })).rejects.toThrow(/margin/);
  await expect(call("bots.send", { text: "〔Note 旁註 c-0001〕", as: "user" })).rejects.toThrow(/margin/);
  expect(await call("bots.send", { text: "〔Note 旁註 c-0001〕\n> 〔Note #abc123〕\nWhat changed?" }))
    .toEqual({ messageId: "13" });
  expect(sent).toHaveBeenCalledTimes(1);
});

it("refuses symlinked Note files, folders and asset entries", async () => {
  const { notes, root } = fixture();
  const dir = join(root, "notes", "one");
  const outside = join(root, "outside");
  writeFileSync(outside, "outside");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const note = join(dir, "note.md");
  symlinkSync(outside, note);
  expect(() => notes.call("one", "write", { text: "invalid" })).toThrow(/Invalid file/);
  expect(readFileSync(outside, "utf8")).toBe("outside");
  rmSync(note);
  const assets = join(dir, "note-assets");
  symlinkSync(root, assets);
  expect(() => notes.call("one", "read", {})).toThrow(/private directory/);
  rmSync(assets);
  mkdirSync(assets, { mode: 0o700 });
  symlinkSync(outside, join(assets, "example.png"));
  expect(notes.asset("one", "example.png")).toBeNull();
});
