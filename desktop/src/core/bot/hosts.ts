// What each collaborator cut out of `Bot` needs from the `Bot` it belongs to, and nothing more (card C6). `Bot` satisfies
// every interface here by itself (it passes `this`), so a test can hand a collaborator a small typed object instead.
// The members are the ones the collaborator's bodies read through `this.host`; the shared `BotContext` is a separate door.
import type { Event, MessageView } from "../../contract";
import type { HostFacts } from "../agent-registry";
import type { Bot } from "../bot";
import type { Conductor, ConductorAction, Engine, CardPick } from "../heads";
import type { ChatRecord } from "../store/records";
import type { AgentHead, PresetTurnIds, Turn } from "./types";

/** BotRecords: the chat log, its persistence and reactions. */
export interface RecordsHost {
  readonly shuttingDown: boolean;
  readonly delivery: { readonly lineMediaStore: string };
  readonly questions: { refuseIfClosed(): void };
  emit(event: Event): void;
  updated(): void;
  deliverTo(
    head: Engine,
    words: string,
    userId: string | null,
    extra?: Partial<Pick<Turn, "conducted" | "handoffId" | "about" | "origin" | "delivery" | "routine" | "released">> & { ids?: PresetTurnIds },
  ): Pick<Turn, "id" | "messageId">;
}

/** BotCards: the components and the cards of the chat. */
export interface CardsHost {
  readonly records: ChatRecord[];
  readonly readOnly: boolean;
  changed(record: ChatRecord): void;
  remove(record: ChatRecord): void;
  updated(): void;
  messageView(record: ChatRecord): MessageView;
}

/** BotQuestions: approvals, blocked calls, and the answers to any question line. */
export interface QuestionsHost {
  readonly records: ChatRecord[];
  readonly head: AgentHead | null;
  readonly problem: string | null;
  readonly turn: Turn | null;
  readonly shuttingDown: boolean;
  readonly conductor: Conductor;
  readonly commandFolder: string;
  readonly appQuestions: Map<string, (index: number) => void>;
  readonly appAnswers: Map<string, (text: string, files: string[]) => boolean>;
  readonly cardPicks: Map<string, CardPick[]>;
  readonly workers: { hostFacts(): HostFacts };
  readonly decisions: { resolveDecision(messageId: string, index: number | null, text: string | undefined): boolean | null };
  readonly guests: { forgetPicks(id: string): void };
  log(line: string): void;
  add(record: ChatRecord, opts?: { archive?: boolean }): void;
  changed(record: ChatRecord): void;
  updated(): void;
  line(id: string): ChatRecord | null;
  conduct(actions: ConductorAction[]): void;
  send(...args: Parameters<Bot["send"]>): ReturnType<Bot["send"]>;
  tellHead(text: string): void;
}
