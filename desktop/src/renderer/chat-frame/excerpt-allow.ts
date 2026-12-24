import type { FrameMessage } from "./protocol";

/**
 * All the floating report's excerpt page (a ticket step's replies) may ask of the app: to read what it draws, to say how
 * tall it is and where to jump, and to open what a reply links. Everything else it posts is dropped (ChatFrame `receive`):
 * it is for reading, and acting on a reply is done in the chat. A new action the excerpt needs is added here.
 */
export const EXCERPT_ACTIONS: ReadonlySet<string> = new Set([
  "ready", "resync",
  "readHtmlRender", "renderChatDiagram", "taskOutput",
  "excerptJump", "excerptHeight",
  // A node of its ticket's chart: switches this window's step (ChatFrame refuses any other ticket or an unknown step).
  "openTicketStep",
  "openURL", "openExternal", "revealFile", "openReport",
]);

/** `card.page` (a component frame's page) is the one message that is not an action. */
export const excerptAllows = (message: FrameMessage): boolean =>
  message.botling === "page" || message.botling === "action" && EXCERPT_ACTIONS.has(message.action?.type);
