// Local-socket admin requests (`admin` -> `res`) for single-machine `botlingd plugins`.
import { z } from "zod";

export const AdminOp = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("report.render"), args: z.array(z.string()) }),
  z.strictObject({ op: z.literal("plugins.list") }),
  z.strictObject({ op: z.literal("plugins.grant"), plugin: z.string().min(1).max(200), tier: z.enum(["none", "read", "request", "write"]) }),
  z.strictObject({ op: z.literal("plugins.revoke"), plugin: z.string().min(1).max(200) }),
]);
export type AdminOp = z.infer<typeof AdminOp>;
