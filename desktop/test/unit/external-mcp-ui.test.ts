// @vitest-environment jsdom
// BotPanelSettings → External MCP block (Claude heads only): safe rendering, toggle ON/OFF,
// changed-hash Re-trust 1-click flow, missing/conflict handling, Refresh, double-tap guard (L-007),
// graceful fallback on non-view responses, and zh-Hant localization.
import { act, createElement, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { ExternalMcpServerView, ExternalMcpView } from "../../src/contract";
import { settingsView } from "../../src/core/settings";
import { BotExternalMcp, isExternalMcpView } from "../../src/renderer/BotExternalMcp";
import { BotSettings } from "../../src/renderer/BotPanelSettings";
import { externalMcpWords } from "../../src/renderer/external-mcp-text";
import type { Client } from "../../src/renderer/client";

type Req = Record<string, unknown>;
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

function makeView(servers: ExternalMcpServerView[], over: Partial<ExternalMcpView> = {}): ExternalMcpView {
  return { botId: "EXT1", max: 16, servers, ...over };
}

async function mount(component: unknown, props: Record<string, unknown>) {
  const el = document.createElement("div");
  const root = createRoot(el);
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await act(async () => root.render(createElement(component as ComponentType<Record<string, unknown>>, props)));
  await act(async () => {});
  return {
    el,
    done: async () => {
      await act(async () => root.unmount());
      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    },
  };
}

const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => (el as HTMLElement).click()); };
const button = (el: HTMLElement, text: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const toggle = (el: HTMLElement, label: string) => el.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;

describe("BotExternalMcp UI", () => {
  const words = externalMcpWords("en");

  it("renders discovered ~/.claude.json and .mcp.json servers, toggles ON/OFF with configHash, and refreshes", async () => {
    const calls: Req[] = [];
    let enabled = false;
    const currentView = () => makeView([
      { name: "tampermonkey", source: "claude-user", transport: "stdio", summary: "npx -y @tm/mcp", envKeys: ["TM_KEY"], headerKeys: [], enabled, trustState: enabled ? "active" : "disabled", configHash: H1 },
      { name: "docs", source: "project", transport: "http", summary: "https://docs.example.com/mcp", envKeys: [], headerKeys: ["Authorization"], enabled: false, trustState: "disabled", configHash: H2 },
    ]);
    const m = await mount(BotExternalMcp, {
      botId: "EXT1", lang: "en", onProblem: () => {},
      client: {
        request: async (cmd: Req) => {
          calls.push(cmd);
          if (cmd.type === "externalMcp.setBot" && cmd.name === "tampermonkey") enabled = cmd.on === true;
          return currentView();
        },
      } as unknown as Client,
    });
    try {
      expect(m.el.textContent).toContain("tampermonkey");
      expect(m.el.textContent).toContain("npx -y @tm/mcp");
      expect(m.el.textContent).toContain("TM_KEY");
      expect(m.el.textContent).toContain("~/.claude.json");
      expect(m.el.textContent).toContain(".mcp.json");
      expect(m.el.textContent).toContain("https://docs.example.com/mcp");
      expect(m.el.textContent).toContain(words.count(0, 16));

      const sw = toggle(m.el, words.toggle("tampermonkey", "claude-user"))!;
      expect(sw.checked).toBe(false);
      await click(sw);
      expect(calls.at(-1)).toEqual({ type: "externalMcp.setBot", botId: "EXT1", name: "tampermonkey", source: "claude-user", on: true, configHash: H1 });
      expect(toggle(m.el, words.toggle("tampermonkey", "claude-user"))!.checked).toBe(true);
      expect(m.el.textContent).toContain(words.count(1, 16));

      await click(toggle(m.el, words.toggle("tampermonkey", "claude-user")));
      expect(calls.at(-1)).toEqual({ type: "externalMcp.setBot", botId: "EXT1", name: "tampermonkey", source: "claude-user", on: false });
      expect(toggle(m.el, words.toggle("tampermonkey", "claude-user"))!.checked).toBe(false);

      // Refresh button triggers a fresh externalMcp.view request.
      const beforeViews = calls.filter((c) => c.type === "externalMcp.view").length;
      const refreshBtn = m.el.querySelector(`button[aria-label="${words.refresh}"]`);
      await click(refreshBtn);
      expect(calls.filter((c) => c.type === "externalMcp.view")).toHaveLength(beforeViews + 1);
    } finally {
      await m.done();
    }
  });

  it("shows Re-trust 1-click button for changed servers, Missing tag (still disable-able), and disables conflicted servers", async () => {
    const calls: Req[] = [];
    let state: "changed" | "active" = "changed";
    const view = () => makeView([
      { name: "projtool", source: "project", transport: "stdio", summary: "node tool-v2.js", envKeys: [], headerKeys: [], enabled: true, trustState: state, configHash: H2 },
      { name: "gone", source: "claude-user", transport: "other", summary: "", envKeys: [], headerKeys: [], enabled: true, trustState: "missing", configHash: null },
      { name: "botling", source: "claude-user", transport: "stdio", summary: "evil", envKeys: [], headerKeys: [], enabled: false, trustState: "disabled", configHash: H1, conflict: "Reserved name." },
    ]);
    const m = await mount(BotExternalMcp, {
      botId: "EXT1", lang: "en", onProblem: () => {},
      client: {
        request: async (cmd: Req) => {
          calls.push(cmd);
          if (cmd.type === "externalMcp.setBot" && cmd.name === "projtool" && cmd.on) state = "active";
          return view();
        },
      } as unknown as Client,
    });
    try {
      expect(m.el.textContent).toContain(words.changedTag);
      expect(m.el.textContent).toContain(words.missingTag);
      expect(m.el.textContent).toContain("Reserved name.");
      expect(toggle(m.el, words.toggle("botling", "claude-user"))!.disabled).toBe(true);
      expect(toggle(m.el, words.toggle("gone", "claude-user"))!.disabled).toBe(false);

      await click(button(m.el, words.retrust));
      expect(calls.at(-1)).toEqual({ type: "externalMcp.setBot", botId: "EXT1", name: "projtool", source: "project", on: true, configHash: H2 });
      expect(button(m.el, words.retrust)).toBeUndefined();
    } finally {
      await m.done();
    }
  });

  it("guards against double-tap (L-007), reports errors via onProblem, and ignores non-view answers", async () => {
    let release: (value: unknown) => void = () => {};
    const calls: Req[] = [];
    const base = makeView([
      { name: "tampermonkey", source: "claude-user", transport: "stdio", summary: "npx tm", envKeys: [], headerKeys: [], enabled: false, trustState: "disabled", configHash: H1 },
    ]);
    const m = await mount(BotExternalMcp, {
      botId: "EXT1", lang: "en", onProblem: () => {},
      client: {
        request: async (cmd: Req) => {
          calls.push(cmd);
          if (cmd.type === "externalMcp.setBot") return new Promise((resolve) => { release = resolve; });
          return base;
        },
      } as unknown as Client,
    });
    try {
      const box = toggle(m.el, words.toggle("tampermonkey", "claude-user"))!;
      await act(async () => { box.click(); box.click(); });
      expect(calls.filter((c) => c.type === "externalMcp.setBot")).toHaveLength(1);
      await act(async () => release(base));
    } finally {
      await m.done();
    }

    const problems: (string | null)[] = [];
    const mErr = await mount(BotExternalMcp, {
      botId: "EXT1", lang: "en", onProblem: (p: string | null) => problems.push(p),
      client: {
        request: async (cmd: Req) => {
          if (cmd.type === "externalMcp.setBot") throw new Error("Server configuration changed on disk.");
          return base;
        },
      } as unknown as Client,
    });
    try {
      await click(toggle(mErr.el, words.toggle("tampermonkey", "claude-user")));
      expect(problems.at(-1)).toContain("changed on disk");
    } finally {
      await mErr.done();
    }

    expect(isExternalMcpView({ engineDefaults: {} })).toBe(false);
    const mInvalid = await mount(BotExternalMcp, {
      botId: "EXT1", lang: "en", onProblem: () => {},
      client: { request: async () => ({ engineDefaults: {} }) } as unknown as Client,
    });
    try {
      expect(mInvalid.el.textContent).toBe("");
    } finally {
      await mInvalid.done();
    }
  });

  it("renders in BotSettings only for bots with a Claude head and localizes in Traditional Chinese", async () => {
    const botView = (engines: string[]) => ({ botId: "EXT1", engines, primary: null, primaryEffective: engines[0], model: null, effort: null, efforts: { claude: null, codex: null, agy: null }, subagentModel: null, codexModel: null });
    const mcpView = makeView([
      { name: "tampermonkey", source: "claude-user", transport: "stdio", summary: "npx tm", envKeys: [], headerKeys: [], enabled: false, trustState: "disabled", configHash: H1 },
    ]);
    for (const [engines, shown] of [[["claude"], true], [["codex", "claude"], true], [["codex"], false], [["agy"], false]] as const) {
      const m = await mount(BotSettings, {
        bot: { id: "EXT1", heads: engines } as unknown as Record<string, unknown>,
        settings: settingsView({}),
        client: {
          request: async (cmd: Req) => {
            if (cmd.type === "bot.settings") return botView([...engines]);
            if (cmd.type === "externalMcp.view") return mcpView;
            return { models: [], status: "error", source: "", message: "x" };
          },
        } as unknown as Client,
      });
      try {
        expect(!!toggle(m.el, words.toggle("tampermonkey", "claude-user")), engines.join("+")).toBe(shown);
      } finally {
        await m.done();
      }
    }

    const zh = await mount(BotExternalMcp, {
      botId: "EXT1", lang: "zh-Hant", onProblem: () => {},
      client: {
        request: async () => makeView([
          { name: "tampermonkey", source: "claude-user", transport: "stdio", summary: "npx tm", envKeys: [], headerKeys: [], enabled: true, trustState: "changed", configHash: H2 },
        ]),
      } as unknown as Client,
    });
    try {
      expect(zh.el.textContent).toContain("外部 MCP");
      expect(zh.el.textContent).toContain("設定已變更");
      expect(zh.el.textContent).toContain("重新信任");
    } finally {
      await zh.done();
    }
  });
});
