// @vitest-environment jsdom
// The research tickets panel's unsent words: the app removes the panel on every tab switch, so a new ticket's, a
// follow-up's or a sub-ticket's draft is kept per ticket until it is sent or emptied.
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { desktop, until } from "../helpers";

afterEach(() => { document.body.replaceChildren(); });

// The stored shape, as far as the panel reads it here (no import: the type moves in bot/ticket-mode).
const ticket = (id: string) => ({
  id, requestId: crypto.randomUUID(), text: "Question " + id, topic: "t", type: "不懂的問題", assigned: null, delivery: "sent", steps: [], reportPath: null,
  judgement: false, parentId: null, origin: null, answer: null, questions: [] as object[], sections: [], solvedAt: null,
  createdAt: "2026-12-12T00:01:00Z", updatedAt: "2026-12-12T00:02:00Z",
});

it("keeps each ticket's draft across a removed panel, and drops it once sent or emptied", async () => {
  const { activate } = await import(/* @vite-ignore */ join(desktop, "out", "builtin-plugins", "botling.tickets", "dist", "web.js"));
  const stored = new Map<string, unknown>();
  const storage = { get: async (key: string) => structuredClone(stored.get(key)), set: async (key: string, value: unknown) => void stored.set(key, structuredClone(value)) };
  const rows = [ticket("T-01"), ticket("T-02")];
  let lose = false;
  const host = async (method: string, params: { question?: { requestId: string; text: string; id: string } }) => {
    if (method === "list") return structuredClone(rows);
    if (method === "ask") {
      const { requestId, text, id } = params.question!;
      const row = rows.find(entry => entry.id === id)!;
      row.questions.push({ requestId, text, at: row.createdAt, delivery: "sent", answer: null });
      return lose ? new Promise(() => {}) : structuredClone(row);
    }
    return null;
  };
  // Each mount is a new frame: the last one is removed with no dispose.
  const mount = async (kept: typeof storage = storage) => {
    document.body.replaceChildren();
    const root = document.createElement("div");
    document.body.append(root);
    activate({ context: { botId: "p" }, host: { call: host }, storage: kept, panels: { register: (_id: string, run: (el: HTMLElement) => () => void) => { run(root); } } });
    await until(() => root.querySelectorAll(".ticket-row").length === 2);
    const box = () => root.querySelector("textarea")!;
    const open = (id: string) => [...root.querySelectorAll<HTMLButtonElement>(".ticket-row")].find(row => row.textContent!.includes("Question " + id))!.click();
    const type = (text: string) => { box().value = text; box().dispatchEvent(new Event("input", { bubbles: true })); };
    return { root, box, open, type };
  };
  const drafts = () => Object.fromEntries(Object.entries((stored.get("drafts:p") ?? {}) as Record<string, { text: string }>).map(([id, draft]) => [id, draft.text]));

  const first = await mount();
  first.open("T-01");
  first.type("follow up one");
  first.open("T-02");
  first.type("follow up two");
  await until(() => drafts()["T-02"] === "follow up two");

  const second = await mount();
  second.open("T-01");
  await until(() => second.box().value === "follow up one");
  second.open("T-02");
  expect(second.box().value).toBe("follow up two");
  second.type("");
  await until(() => !("T-02" in drafts()));

  // Sent, but the panel is removed before the answer: the draft does not come back.
  lose = true;
  second.open("T-01");
  second.box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => rows[0]!.questions.length === 1);
  const third = await mount();
  await until(() => !("T-01" in drafts()));
  third.open("T-01");
  expect(third.box().value).toBe("");
  expect(rows[0]!.questions).toHaveLength(1);

  // A table that could not be read is never written over.
  stored.set("drafts:p", { "T-02": { text: "kept", type: "不懂的問題", fork: null } });
  const blind = await mount({ get: async (key: string) => { if (key.startsWith("drafts:")) throw new Error("read"); return storage.get(key); }, set: storage.set });
  blind.open("T-01");
  blind.type("new words");
  await new Promise(done => setTimeout(done, 400));
  expect(drafts()).toEqual({ "T-02": "kept" });
});
