// Pure move planning (A1.6): whether an agent may change owner, and how. An owner move ("owner") only changes which
// bot sees the agent's row and gets its reports; the agent keeps running on its host. A Claude subagent inside its parent's
// run (a sidechain) cannot change owner until A3 (claudeOwnerMoves); its old way out, a hand-off into a new sub bot, was
// removed with sub bots on 2026-12-18.
import { displayName, type Engine } from "./heads";
import { isDetached, type AgentRecord, type BotRef } from "./agent-registry";

/** A bot as planning needs it. */
export interface BotFacts {
  id: string;
  name: string;
  role: "main" | "manager" | "bot";
  /** A child chat's project bot. */
  parent: string | null;
  maintainer: boolean;
  problem: string | null;
  folder: string;
  /** The head it was created with (its agents' owner/host refs name it), and every head it has. */
  engine: Engine;
  heads: Engine[];
  /** The main head the user chose (`Bot.mainHead`). */
  main: Engine;
}

export type MoveTarget = { kind: "bot"; botId: string } | { kind: "back" };

export interface MoveFacts {
  owner: BotFacts;
  host: BotFacts | null;
  /** The bot named by a `bot` target (null: there is no such bot now). */
  target?: BotFacts | null;
  /** The project bot of the owner (itself, or a child chat's `parent`): its family is listed first. */
  project?: BotFacts | null;
  /** A move of this agent is under way. */
  pending: boolean;
  claudeOwnerMoves: boolean;
}

export type MovePlan = { mode: "owner"; to: BotRef } | { refuse: string };

/**
 * A Claude subagent inside its parent's process (a sidechain) cannot change owner, until A3 lets a background one do so
 * (claudeOwnerMoves). Every app-managed worker (Codex, Antigravity, a Claude worker process) changes owner.
 */
const sidechainStays = (rec: AgentRecord, facts: Pick<MoveFacts, "claudeOwnerMoves">) =>
  rec.host.kind === "claude-sidechain" && !(rec.background && facts.claudeOwnerMoves);

/** Why this agent cannot move at all (null: it can, somewhere). */
export function unmovable(rec: AgentRecord, facts: Pick<MoveFacts, "owner" | "pending" | "claudeOwnerMoves">): string | null {
  if (rec.state === "lost") return "Its host is gone, so it cannot be moved.";
  if (facts.pending) return "A move of it is still under way.";
  if (sidechainStays(rec, facts)) return "A Claude subagent runs inside its parent's turn, so it cannot move to another bot; only app-managed workers can.";
  return null;
}

export function planMove(rec: AgentRecord, to: MoveTarget, facts: MoveFacts): MovePlan {
  const blocked = unmovable(rec, facts);
  if (blocked) return { refuse: blocked };
  if (to.kind === "back" || (to.kind === "bot" && to.botId === rec.host.botId && to.botId !== facts.owner.id)) {
    if (!isDetached(rec)) return { refuse: `It is already with ${facts.owner.name}.` };
    if (!facts.host) return { refuse: "Its host is gone, so it cannot be moved." };
    return { mode: "owner", to: { botId: rec.host.botId, engine: rec.host.engine } };
  }
  const target = facts.target ?? null;
  if (!target) return { refuse: "There is no such bot." };
  if (target.id === facts.owner.id) return { refuse: `It already belongs to ${target.name}.` };
  if (target.role === "main") return { refuse: "The main bot cannot take agents." };
  if (target.maintainer) return { refuse: "Maintainer cannot take agents." };
  if (target.problem) return { refuse: `${target.name} cannot run now: ${target.problem}` };
  return { mode: "owner", to: { botId: target.id, engine: target.engine } };
}

/** "Codex", "Antigravity", "Claude". */
export const agentEngineName = (engine: Engine) => displayName(engine);
