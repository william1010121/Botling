// Card R19: every state in the failure table (docs/remote-server-ssh.md "Failure modes") and every stop state of the
// supervisor (R05), the link (R09) and setup (R07/R08) has a visible row text in Settings → Satellites (CS-14).
import { describe, expect, it } from "vitest";
import type { SatelliteSetupRunView, SatelliteStatusView, SatelliteView } from "../../src/contract/satellites";
import { SATELLITE_SETUP_STEPS } from "../../src/contract/satellites";
import { KNOWN, rowLine, stepText, type Lang } from "../../src/renderer/satellites-text";
import type { PeerLinkStopReason } from "../../src/server/satellites/link";
import type { StopReason } from "../../src/server/satellites/supervisor";
import type { SetupErrorKind } from "../../src/server/satellites/setup";

const NOW = 10_000_000;
const sat = (over: Partial<SatelliteView> = {}): SatelliteView => ({ id: "s1", alias: "buildbox", name: "box", state: "ready", folders: [], bundle: "4.0.0+abcdef0123", addedAt: 1, setupAt: 2, ...over });
const run = (over: Partial<SatelliteSetupRunView>): SatelliteSetupRunView => ({ satelliteId: "s1", phase: "running", step: null, startedAt: 1, endedAt: null, bundle: "4.0.0+abc", ...over });
const status = (over: Partial<SatelliteStatusView>): SatelliteStatusView => ({ satelliteId: "s1", ssh: null, link: null, ...over });
const link = (over: Partial<NonNullable<SatelliteStatusView["link"]>>): NonNullable<SatelliteStatusView["link"]> => ({ kind: "live", linkedAt: NOW - 1000, bundle: "4.0.0+abc", engines: ["claude"], ...over });

describe("Settings → Satellites row texts", () => {
  for (const lang of ["en", "zh-Hant"] as Lang[]) {
    it(`${lang}: every stop reason and setup error kind has its own words, and the outside message stays visible`, () => {
      // The types' members, written out: a new reason without words here fails to compile (satisfies) or this test.
      const ssh = ["host-key", "auth", "no-agent", "unknown-alias", "fork"] as const satisfies readonly StopReason[];
      // Every member: a reason added to StopReason without words here fails to compile.
      const _all: Record<StopReason, true> = Object.fromEntries(ssh.map((reason) => [reason, true])) as { [K in (typeof ssh)[number]]: true };
      void _all;
      const links = ["not-satellite", "token", "incompatible", "diverged", "store"] as const satisfies readonly PeerLinkStopReason[];
      const setup = ["linger", "systemd", "config", "service", "health", "remove"] as const satisfies readonly Exclude<SetupErrorKind, "exit">[];
      expect(KNOWN.ssh.slice().sort()).toEqual([...ssh].sort());
      expect(KNOWN.link.slice().sort()).toEqual([...links].sort());
      for (const kind of setup) expect(KNOWN.setup, kind).toContain(kind);
      const texts = new Set<string>();
      for (const reason of ssh) {
        const line = rowLine(sat(), undefined, status({ ssh: { kind: "stopped", reason, message: "MSG-SSH" } }), lang, NOW);
        expect(line).toMatchObject({ tone: "error", retry: true });
        expect(line.text).toContain("MSG-SSH");
        texts.add(line.text);
      }
      for (const reason of links) {
        const line = rowLine(sat(), undefined, status({ link: link({ kind: "stopped", reason, message: "MSG-LINK" }) }), lang, NOW);
        expect(line).toMatchObject({ tone: "error", retry: true });
        expect(line.text).toContain("MSG-LINK");
        texts.add(line.text);
      }
      for (const kind of [...setup, "platform", "busy", "hash", "exit", "whatever"]) {
        const line = rowLine(sat({ state: "setup" }), run({ phase: "failed", error: { kind, message: "MSG-SETUP" } }), undefined, lang, NOW);
        expect(line.tone, kind).toBe("error");
        expect(line.text).toContain("MSG-SETUP");
        texts.add(line.text);
      }
      // Each reason reads differently (no two share one generic text), the fallbacks aside.
      expect(texts.size).toBe(ssh.length + links.length + setup.length + 5 - 1);
    });

    it(`${lang}: linger shows its command verbatim; running steps, waiting, offline, connecting, live, not set up, damaged`, () => {
      const linger = rowLine(sat({ state: "setup" }), run({ phase: "failed", error: { kind: "linger", message: "off", command: "sudo loginctl enable-linger ana" } }), undefined, lang, NOW);
      expect(linger.command).toBe("sudo loginctl enable-linger ana");
      for (const step of SATELLITE_SETUP_STEPS) expect(rowLine(sat(), run({ step }), undefined, lang, NOW)).toEqual({ tone: "busy", text: stepText(step, lang) });
      expect(new Set(SATELLITE_SETUP_STEPS.map((step) => stepText(step, lang))).size).toBe(SATELLITE_SETUP_STEPS.length);
      // A running setup wins over a stop state (the user just acted); a stop state wins over an old failure.
      expect(rowLine(sat(), run({ step: "health" }), status({ ssh: { kind: "stopped", reason: "auth" } }), lang, NOW).tone).toBe("busy");
      expect(rowLine(sat(), run({ phase: "failed", error: { kind: "health", message: "x" } }), status({ ssh: { kind: "stopped", reason: "auth" } }), lang, NOW).retry).toBe(true);
      expect(rowLine(sat(), run({ phase: "waiting", workers: 3 }), undefined, lang, NOW)).toMatchObject({ tone: "warn", text: expect.stringContaining("3") });
      expect(rowLine(sat(), run({ phase: "waiting", workers: null }), undefined, lang, NOW).tone).toBe("warn");
      const offline = rowLine(sat(), undefined, status({ link: link({ kind: "waiting", message: "botlingd exited 75: the data folder is locked" }) }), lang, NOW);
      expect(offline).toMatchObject({ tone: "warn", text: expect.stringContaining("exited 75") });
      expect(rowLine(sat(), undefined, status({ link: link({ kind: "off", linkedAt: NOW - 3 * 3_600_000 }) }), lang, NOW).tone).toBe("warn");
      expect(rowLine(sat(), undefined, status({ ssh: { kind: "unverified" } }), lang, NOW).tone).toBe("busy");
      expect(rowLine(sat(), undefined, status({ ssh: { kind: "connecting" } }), lang, NOW).tone).toBe("busy");
      expect(rowLine(sat(), undefined, status({ ssh: { kind: "live" }, link: link({}) }), lang, NOW)).toMatchObject({ tone: "ok", text: expect.stringContaining("4.0.0+abc") });
      expect(rowLine(sat({ state: "setup", bundle: null, setupAt: null }), undefined, undefined, lang, NOW).tone).toBe("idle");
      expect(rowLine(sat(), undefined, undefined, lang, NOW).tone).toBe("idle");
      expect(rowLine(sat({ corrupt: true }), undefined, undefined, lang, NOW).tone).toBe("error");
      for (const line of [linger, offline]) expect(line.text.trim().length).toBeGreaterThan(0);
    });
  }
});
