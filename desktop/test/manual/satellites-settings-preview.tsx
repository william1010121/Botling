// Isolated acceptance fixture for Settings → Satellites (R19): the real SatellitesSettings component in the Settings
// sheet's own markup and the app's built stylesheet (out/renderer/styles.css), with a fake client that answers the
// satellites.* commands with one satellite per state of the failure table. It cannot reach SSH or botlingd.
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { SatellitesSettings } from "../../src/renderer/SatellitesSettings";
import type { Client } from "../../src/renderer/client";
declare global { interface Window { previewCalls: unknown[]; previewLang: "en" | "zh-Hant"; previewMode: string } }
window.previewCalls = [];
const now = Date.now();
const bundle = "4.0.0+3f9a1c2e8b7d";
const sat = (id: string, alias: string, name: string, state: "setup" | "ready", folders: { id: string; label: string; path: string }[] = []) =>
  ({ id, alias, name, state, folders, bundle: state === "ready" ? bundle : null, addedAt: now - 86_400_000, setupAt: state === "ready" ? now - 3_600_000 : null });
const list = {
  satellites: [
    sat("s1", "gpu-box", "gpu", "ready", [{ id: "f1", label: "api", path: "/home/ana/src/api" }, { id: "f2", label: "ml", path: "/srv/ml" }]),
    sat("s2", "buildbox", "build", "setup"),
    sat("s3", "lab.lan", "lab", "setup"),
    sat("s4", "old-ci", "ci", "ready", [{ id: "f3", label: "repo", path: "/home/ci/repo" }]),
    sat("s5", "nas", "nas", "ready"),
    sat("s6", "edge", "edge", "ready"),
    sat("s7", "spare", "spare", "setup"),
  ],
  runs: [
    { satelliteId: "s2", phase: "running", step: "install", startedAt: now - 40_000, endedAt: null, bundle },
    { satelliteId: "s3", phase: "failed", step: "linger", startedAt: now - 90_000, endedAt: now - 80_000, bundle,
      error: { kind: "linger", message: "Linger is off for ana on lab.lan (loginctl show-user ana -p Linger: no).", command: "sudo loginctl enable-linger ana" } },
    { satelliteId: "s6", phase: "waiting", step: null, startedAt: now - 60_000, endedAt: now - 50_000, bundle, workers: 2 },
  ],
  statuses: [
    { satelliteId: "s1", ssh: { kind: "live" }, link: { kind: "live", linkedAt: now - 600_000, bundle, engines: ["claude"] } },
    { satelliteId: "s4", ssh: { kind: "stopped", reason: "host-key", message: "The satellite's host key changed or is not known; Botling never accepts a host key. Check it with ssh, then retry." }, link: null },
    { satelliteId: "s5", ssh: { kind: "live" }, link: { kind: "stopped", reason: "diverged", message: "a batch for another logId without a reset", linkedAt: now - 7_200_000, bundle, engines: [] } },
    { satelliteId: "s6", ssh: { kind: "live" }, link: { kind: "live", linkedAt: now - 30_000, bundle: "3.9.2+77aa01bc", engines: ["claude", "codex"] } },
  ],
};
const empty = { satellites: [], runs: [], statuses: [] };
const client = {
  request: async (cmd: { type: string }) => {
    window.previewCalls.push(cmd);
    if (cmd.type === "satellites.list") return window.previewMode === "empty" ? empty : list;
    if (cmd.type === "satellites.aliases") return { aliases: ["gpu-box", "buildbox", "lab.lan", "old-ci", "nas", "edge", "spare", "pi4"] };
    // A setup that takes a while to answer, so a second press lands while the first is in flight.
    if (cmd.type === "satellites.setup") return new Promise((resolve) => setTimeout(() => resolve({ run: { phase: "running" } }), 400));
    return {};
  },
  onEvent: () => () => {},
} as unknown as Client;
const lang = window.previewLang;
const zh = lang === "zh-Hant";
const nav: [string, string[]][] = zh
  ? [["App", ["General", "Appearance", "Shortcuts"]], ["Bots", ["Models & workers", "Permissions", "Chat & reports", "Skills"]], ["Connect", ["Engine setup", "Satellites", "Plugins"]], ["Advanced", ["Updates", "Developer"]]]
  : [["App", ["General", "Appearance", "Shortcuts"]], ["Bots", ["Models & workers", "Permissions", "Chat & reports", "Skills"]], ["Connect", ["Engine setup", "Satellites", "Plugins"]], ["Advanced", ["Updates", "Developer"]]];
createRoot(document.getElementById("root")!).render(
  h("div", { className: "settings-backdrop" },
    h("div", { className: "settings", role: "dialog", "aria-label": "Settings" },
      h("nav", { className: "settings-side" },
        h("input", { className: "settings-search", type: "search", placeholder: "Search settings" }),
        ...nav.map(([title, pages]) => h("div", { key: title, className: "settings-nav-group" },
          h("div", { className: "settings-nav-title" }, title),
          ...pages.map((page) => h("button", { key: page, type: "button", className: `settings-tab${page === "Satellites" ? " on" : ""}` }, page))))),
      h("section", { className: "settings-main" },
        h("header", { className: "settings-header" }, h("h2", null, "Satellites"), h("button", { type: "button", className: "settings-done" }, "Done")),
        h("div", { className: "settings-body" }, h(SatellitesSettings, { client, lang }))))));
