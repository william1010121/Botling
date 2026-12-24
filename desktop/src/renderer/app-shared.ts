import { type ReactNode } from "react";
import { RequestFailed } from "./client";
import type { LeaveMarks } from "./sub-bot-nav";

/** Where you left each project bot for its child chat (its newest line then): the chat page's "New while you were in X". */
export const leaveMarks: { current: LeaveMarks } = { current: {} };

/** What the page says when a request fails: the message of a refused request, or the failure's own text. */
export const failureText = (failure: unknown): string => (failure instanceof RequestFailed ? failure.error.message : String((failure as Error)?.message ?? failure));

/** What Botling Web (desktop/mobile/) puts in the same chrome: a control at the start of the chat's
 * header (the phone's bot list button) and the left column's foot in place of the desktop's add,
 * plugin and settings controls, which the web has no commands for. The desktop passes neither. */
export interface WebChrome { headerLead?: ReactNode; railFooter: ReactNode }
