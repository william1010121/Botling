// Schemas and implementations for the chat API methods.
import type { CHAT_API } from "../../../contract/plugin-api/chat";
import type { Handlers } from "./types";

export const chatHandlers = {} satisfies Handlers<typeof CHAT_API>;
