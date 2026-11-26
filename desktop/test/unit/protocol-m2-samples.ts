import type { Message, Sender, SessionKind } from "../../src/protocol";

export const m2Samples = {
  admin: { sender: "fe", session: { local: true }, message: { t: "admin", req: "a1", op: { op: "plugins.list" } } },
} satisfies Record<string, { message: Message; sender: Sender; session: SessionKind }>;
export type M2Type = keyof typeof m2Samples;
