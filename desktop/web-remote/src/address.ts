// Remote v1 page: the chat on screen, after `#` in the page's address, so two windows of a browser each keep their own.
// A fragment is never sent to the relay.

export interface ChatAt { hostId: string; botId: string }

const ID = /^[A-Za-z0-9_.:-]{1,200}$/;

export const chatAddress = (hostId: string, botId: string): string => `#chat=${hostId}/${botId}`;

/** Null: not an address of a chat. */
export function parseChatAddress(hash: string): ChatAt | null {
  const [hostId, botId, ...rest] = hash.startsWith("#chat=") ? hash.slice("#chat=".length).split("/") : [];
  return hostId && botId && !rest.length && ID.test(hostId) && ID.test(botId) ? { hostId, botId } : null;
}
