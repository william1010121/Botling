// @vitest-environment jsdom
// The settings panel's "Always allowed" row and list: an entry leaves only when the core says it is gone, a failure
// is said, and a read asked before a removal does not put the entry back.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { AlwaysAllowed, alwaysEntry } from "../../src/renderer/AlwaysAllowed";
import { fakeClient, setReactActEnvironment } from "../helpers/typed-fakes";

type Req = Record<string, unknown>;

async function mount(answer: (cmd: Req) => Promise<unknown>) {
  const el = document.createElement("div");
  const root = createRoot(el);
  setReactActEnvironment(true);
  const client = fakeClient(answer);
  const render = async (phase: string) => { await act(async () => root.render(createElement(AlwaysAllowed, { client, botId: "b", phase, lang: "en" }))); };
  await render("idle");
  return {
    el, render,
    done: async () => { await act(async () => root.unmount()); setReactActEnvironment(false); },
  };
}
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => (el as HTMLElement).click()); };
const open = (el: HTMLElement) => el.querySelector(".always-allowed-open");
const listed = (el: HTMLElement) => [...el.querySelectorAll(".always-allowed-list code")].map((code) => code.textContent);
const removers = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>(".always-allowed-list button")];

describe("AlwaysAllowed", () => {
  it("names each entry in words", () => {
    expect(alwaysEntry("Edit", "en")).toEqual({ what: "Every use of the tool", value: "Edit", every: true });
    expect(alwaysEntry("Bash(echo (a))", "en")).toEqual({ what: "Command", value: "echo (a)", every: false });
    expect(alwaysEntry("Edit(//tmp/a.txt)", "en").value).toBe("/tmp/a.txt");
    expect(alwaysEntry("Read(/notes.md)", "en").value).toBe("./notes.md");
    expect(alwaysEntry("WebFetch(domain:example.com)", "en").value).toBe("example.com");
  });

  it("shows the count, and removes only on the core's answer", async () => {
    let reply!: (value: unknown) => void;
    const calls: Req[] = [];
    const m = await mount((cmd) => {
      calls.push(cmd);
      if (cmd.type === "bot.alwaysAllowed") return Promise.resolve({ entries: ["Edit", "Bash(make)"] });
      return new Promise((resolve) => { reply = resolve; });
    });
    try {
      expect(open(m.el)!.textContent).toContain("2");
      await click(open(m.el));
      await click(removers(m.el)[1]);
      expect(calls.at(-1)).toEqual({ type: "bot.alwaysAllowed.remove", botId: "b", entry: "Bash(make)" });
      expect(listed(m.el)).toEqual(["Edit", "make"]);
      expect(removers(m.el)[1]!.disabled).toBe(true);
      await act(async () => reply({ entries: ["Edit"] }));
      expect(listed(m.el)).toEqual(["Edit"]);
      expect(open(m.el)!.textContent).toContain("1");
    } finally { await m.done(); }
  });

  it("says a failure and keeps the entry", async () => {
    const m = await mount((cmd) => cmd.type === "bot.alwaysAllowed" ? Promise.resolve({ entries: ["Edit"] }) : Promise.reject(new Error("disk full")));
    try {
      await click(open(m.el));
      await click(removers(m.el)[0]);
      expect(listed(m.el)).toEqual(["Edit"]);
      expect(m.el.querySelector('[role="alert"]')!.textContent).toContain("disk full");
      expect(removers(m.el)[0]!.disabled).toBe(false);
    } finally { await m.done(); }
  });

  it("a read asked before the removal does not put the entry back", async () => {
    let late!: (value: unknown) => void;
    let reads = 0;
    const m = await mount((cmd) => {
      if (cmd.type === "bot.alwaysAllowed.remove") return Promise.resolve({ entries: [] });
      return ++reads < 3 ? Promise.resolve({ entries: ["Edit"] }) : new Promise((resolve) => { late = resolve; });
    });
    try {
      await click(open(m.el));
      await m.render("busy"); // the third read, still unanswered
      await click(removers(m.el)[0]);
      await act(async () => late({ entries: ["Edit"] }));
      expect(listed(m.el)).toEqual([]);
      expect(m.el.querySelector(".always-allowed-empty")).toBeTruthy();
    } finally { await m.done(); }
  });
});
