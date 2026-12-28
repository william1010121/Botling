/**
 * What `core/bot` may ask of a head (claude, Codex, Antigravity) without naming the vendor.
 * Workers have `WorkerAdapter`; heads have this. Each question the bot used to answer with
 * `instanceof <X>Head` is one member here, named for the capability, not the vendor.
 *
 * The three head classes implement it (`ClaudeHead`, `CodexHead`, `AgyAcpHead`). The values live on the
 * classes for now; a later card links them to the engine capabilities table.
 */
import type { ChartResources } from "../chart-skill";
import type { Engine } from "../heads";
import type { TerminateResult } from "../process/tree";
import type { WorkerCore } from "../worker-core";
import type { CodexSession } from "./codex";
import type { HeadConfig } from "./head";

/** How your message reaches a head whose turn is under way. */
export type SteerMode =
  /** It cannot take words into a running prompt (ACP has no steer). */
  | "none"
  /** Into the turn itself (Codex `turn/steer`). */
  | "turn-steer"
  /** On its stdin; it reads the line at its next step (claude). */
  | "stdin";

/** Which turns the user's message may pause (work the user did not start: a routine, a report, handed-over work). */
export type PauseScope = "any" | "conducted" | "never";

export interface HeadCapabilities {
  /** Answers "can your words join a turn under way, and how?" (`canSteer`, `steerInto`, `hearNow`). */
  readonly steer: SteerMode;
  /** Answers "may your message pause work you did not start?" (`canPause`): every such turn, only handed-over (conducted) work, or never. */
  readonly pause: PauseScope;
  /** Answers "can a line ride on the next tool result of the turn under way?" (`offerInsert`, `withdrawInsert`): every tool it calls is the app's. */
  readonly insertAtToolResult: boolean;
  /** Answers "does the head register its own pid for crash cleanup before its first RPC?" (`ensureHead` must not record it again). */
  readonly registersOwnPid: boolean;
  /** Answers "does a restart need the provider's id of the turn under way to continue it?" (`restartEntries`: with none, the delivery is unconfirmed). */
  readonly confirmsRestartTurn: boolean;
}

export const HEAD_CAPABILITIES = {
  claude: { steer: "stdin", pause: "any", insertAtToolResult: false, registersOwnPid: false, confirmsRestartTurn: false },
  codex: { steer: "turn-steer", pause: "conducted", insertAtToolResult: false, registersOwnPid: false, confirmsRestartTurn: true },
  agy: { steer: "none", pause: "never", insertAtToolResult: true, registersOwnPid: true, confirmsRestartTurn: false },
} as const satisfies Record<Engine, HeadCapabilities>;

export interface HeadAdapter {
  readonly engine: Engine;
  readonly capabilities: HeadCapabilities;

  // Shared operations.
  readonly running: boolean;
  /** -1 while there is no process. */
  readonly pid: number;
  readonly exited: Promise<void>;
  send(text: string, id: string, images?: string[], options?: { now?: boolean; chart?: ChartResources }): void;
  interrupt(): string;
  finish(): void;
  terminate(graceMs?: number): Promise<TerminateResult>;

  // Optional capability members: present only on the engine that has them.
  /** Codex: takes words into the turn under way (`steer: "turn-steer"`). False: no turn of ours to join. */
  steer?(text: string, offerId?: string): boolean;
  /** Antigravity (`insertAtToolResult`): offers a line to the turn under way; false: no tool result to ride on. */
  offerInsert?(id: string, text: string): boolean;
  /** Antigravity: a finished worker's report waits for this head to start its turn. */
  reportsWaiting?(): boolean;
  /** Antigravity: takes an offered line back. */
  withdrawInsert?(id: string): boolean;
  /** Antigravity: its stop began and its process group is not confirmed gone yet. */
  readonly retiring?: boolean;
  /** Antigravity: whether its process group is gone, checked now. */
  groupConfirmedGone?(): boolean;
  /** Codex (its thread session) and Antigravity (its ACP head, once started): what holds the core of the workers it runs. */
  readonly session?: { readonly core: WorkerCore };
  /** Codex: what a restart needs to carry on (workers at work, why it must not, the turn to continue). */
  readonly restartWorkers?: CodexSession["restartWorkers"];
  /** Also Antigravity's (a worker's report being shown). */
  readonly restartBlocker?: CodexSession["restartBlocker"];
  readonly restartTurn?: CodexSession["restartTurn"];
  /** claude: the launch config a restart resumes from (cwd, env). */
  readonly nativeConfig?: HeadConfig;
}
