import type { MessageView } from "../../contract";
import type { ChatState } from "../../../../Web/src/types";
import { stamp } from "../payload";

/** The page's state for a few lines shown to read: each reply under its time, nothing to type into or press on. */
export function excerptState(state: ChatState, lines: readonly MessageView[], now = new Date()): ChatState {
  return {
    ...state, excerpt: true, working: false, ticketMode: false, tickets: undefined, pluginData: null, decorations: [], feedback: false, badChart: false,
    handoffs: null, rounds: null, liveRuns: [], callIns: [], answeringIn: null, waitingForWorkers: false,
    messages: state.messages.map(message => {
      const line = lines.find(candidate => candidate.id === message.id);
      return { ...message, stamp: message.role === "bot" && line ? stamp([line], 0, now) : null, open: false, choices: null, openable: false };
    }),
  };
}
