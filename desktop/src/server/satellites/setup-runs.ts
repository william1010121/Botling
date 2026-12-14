// A satellite's setup (or upgrade) runs as Settings starts them (card R19; the steps are R07/R08's setUpSatelliteHost).
// One run per satellite at a time, kept in botlingd's memory; the window reads them in `satellites.list`'s `runs`.
//
// Guards (each with a test in test/unit/satellite-setup-runs.test.ts):
// - Single flight (L-007, CS-11): the run is recorded before the first await, so a second `satellites.setup` for the
//   same satellite, a double press or a retried slot, is refused while the first runs; the runner is called once.
// - Fail closed: no runner (no bundle or SSH transport in this build), the switch off, an unknown or removed satellite,
//   a damaged record, or a preflight reason (R-ship: this build's bundle is missing): refused before anything runs.
// - Handoffs (cross-machine CS-02): while a run is `running`, `handoffRefusal(id)` answers a reason, so the primary
//   refuses a new handoff to that satellite (R12/R13 ask it right before they send, after their own awaits).
// - Record (CS-02): only a `ready` outcome is recorded (registry.recordSetup re-checks the switch and that the satellite
//   is still there inside its write transaction), so a satellite removed during the run is not marked set up.
// - Outside text (ssh stderr inside setup errors) reaches the window as one clean line; the linger command stays verbatim
//   apart from control characters (the user copies it; the app never runs sudo).
import type { SatelliteSetupRunView, SatelliteSetupStep } from "../../contract/satellites";
import { peerCleanLine } from "../peer/clean-line";
import { SatelliteRegistryError, type Satellite, type SatelliteRegistry } from "./registry";

const MESSAGE_MAX = 600;
const COMMAND_MAX = 300;

/** What one run ends with: `waiting` keeps the old service running while workers run (R08). */
export type SatelliteSetupOutcome = { outcome: "ready"; bundle: string } | { outcome: "waiting"; bundle: string; workers: number | null };

/** Sets one satellite up over its SSH master (setUpSatelliteHost with this build's bundle), telling each step. */
export type SatelliteSetupRunner = (satellite: Satellite, onStep: (step: SatelliteSetupStep) => void) => Promise<SatelliteSetupOutcome>;

export interface SatelliteSetupRunsHost {
  readonly registry: Pick<SatelliteRegistry, "resolve" | "recordSetup">;
  /** The experimental switch, read on every start. */
  switchOn(): boolean;
  /** Absent: this build cannot set satellites up (no bundle or SSH transport); every start is refused. */
  readonly runner?: SatelliteSetupRunner;
  /** The bundle a run installs, for the progress row. */
  bundleVersion?(): string | null;
  /**
   * R-ship: why no run can start now (this build's bundle is missing or unreadable), one line; null: it can. Asked on
   * every start after the runner check; a throw refuses too (fail closed).
   */
  preflight?(): string | null;
  now(): number;
  log?(line: string): void;
  /** Told after a run recorded a satellite as set up (R15: its `server:` row changes). */
  recorded?(): void;
}

const NO_RUNNER = "Setting a satellite up needs this build's satellite bundle and SSH transport (not in this build yet).";

function errorOf(error: unknown): NonNullable<SatelliteSetupRunView["error"]> {
  const raw = error instanceof Error ? error.message : String(error);
  // SetupError / InstallError carry `kind`; a registry refusal (recordSetup) carries `code`.
  const tag = error instanceof Error ? ((error as { kind?: unknown }).kind ?? (error as { code?: unknown }).code) : undefined;
  const kind = typeof tag === "string" && tag ? tag : "error";
  const command = error instanceof Error ? (error as { command?: unknown }).command : undefined;
  return {
    kind: peerCleanLine(kind, 40),
    message: peerCleanLine(raw || "Setup failed.", MESSAGE_MAX),
    ...(typeof command === "string" && command ? { command: peerCleanLine(command, COMMAND_MAX) } : {}),
  };
}

export class SatelliteSetupRuns {
  private readonly runs = new Map<string, SatelliteSetupRunView>();
  private readonly settling = new Map<string, Promise<void>>();

  constructor(private readonly host: SatelliteSetupRunsHost) {}

  /**
   * Starts a setup run and answers at once with its first view. Refused (SatelliteRegistryError) while one runs for
   * the satellite, without a runner, with the switch off, or for a satellite that is not there or is damaged.
   */
  start(satelliteId: string): SatelliteSetupRunView {
    let on = false;
    try { on = this.host.switchOn() === true; } catch { on = false; }
    if (!on) throw new SatelliteRegistryError("forbidden", "SSH satellites are turned off (Settings → Developer).");
    const satellite = this.host.registry.resolve(satelliteId);
    if (!satellite || satellite.state === "gone") throw new SatelliteRegistryError("not_found", "No such satellite.");
    if (satellite.corrupt) throw new SatelliteRegistryError("conflict", `${satellite.name || satelliteId}'s stored record is damaged; set its folders again first.`);
    if (this.inProgress(satelliteId)) throw new SatelliteRegistryError("conflict", `${satellite.name}'s setup is already running.`);
    const runner = this.host.runner;
    if (!runner) throw new SatelliteRegistryError("unavailable", NO_RUNNER);
    const refused = this.preflight();
    if (refused !== null) throw new SatelliteRegistryError("unavailable", peerCleanLine(refused, MESSAGE_MAX));
    // Recorded before the first await: a second start sees it (single flight).
    const run: SatelliteSetupRunView = { satelliteId, phase: "running", step: null, startedAt: this.host.now(), endedAt: null, bundle: this.bundleVersion() };
    this.runs.set(satelliteId, run);
    const done = this.execute(satellite, run, runner);
    this.settling.set(satelliteId, done);
    return { ...run };
  }

  /** True while the satellite's setup runs: no new handoff goes to it. */
  inProgress(satelliteId: string): boolean {
    return this.runs.get(satelliteId)?.phase === "running";
  }

  /** The reason a new handoff to the satellite is refused now (its setup or upgrade runs), or null (R12/R13). */
  handoffRefusal(satelliteId: string): string | null {
    return this.inProgress(satelliteId) ? "The satellite is being set up or upgraded; try again when its setup has finished." : null;
  }

  /** The latest run of each satellite since botlingd started. */
  views(): SatelliteSetupRunView[] {
    return [...this.runs.values()].map((run) => ({ ...run, ...(run.error ? { error: { ...run.error } } : {}) }));
  }

  /** Resolves when the satellite's current run has ended (tests, close). */
  settled(satelliteId: string): Promise<void> {
    return this.settling.get(satelliteId) ?? Promise.resolve();
  }

  /** Forgets a removed satellite's finished run. A running one stays (it ends `failed`: recordSetup refuses a gone satellite). */
  forget(satelliteId: string): void {
    if (!this.inProgress(satelliteId)) this.runs.delete(satelliteId);
  }

  private preflight(): string | null {
    if (!this.host.preflight) return null;
    try { return this.host.preflight(); } catch { return "This build's satellite bundle could not be checked."; }
  }

  private bundleVersion(): string | null {
    try { return this.host.bundleVersion?.() ?? null; } catch { return null; }
  }

  private async execute(satellite: Satellite, run: SatelliteSetupRunView, runner: SatelliteSetupRunner): Promise<void> {
    const current = () => this.runs.get(satellite.id) === run;
    try {
      const result = await runner(satellite, (step) => { if (current() && run.phase === "running") run.step = step; });
      run.bundle = peerCleanLine(result.bundle, 200);
      if (result.outcome === "waiting") {
        run.phase = "waiting";
        run.workers = result.workers;
      } else {
        // CS-02: the switch and the satellite are checked again inside recordSetup's write transaction.
        await this.host.registry.recordSetup(satellite.id, result.bundle);
        run.phase = "ready";
        run.step = null;
        try { this.host.recorded?.(); } catch (error) { this.host.log?.(`satellites: after setup of ${satellite.id}: ${peerCleanLine(String(error), 200)}`); }
      }
    } catch (error) {
      run.phase = "failed";
      run.error = errorOf(error);
      this.host.log?.(`satellites: setup of ${satellite.id} failed (${run.error.kind}): ${run.error.message}`);
    } finally {
      run.endedAt = this.host.now();
    }
  }
}
