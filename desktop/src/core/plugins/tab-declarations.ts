import { z } from "zod";
import { Engine } from "../../contract/views";
import { botName } from "../projects";

export const TabBotDeclaration = z.strictObject({
  default: z.enum(["owner", "own"]),
  engine: z.union([Engine, z.literal("any")]).optional(),
  name: z.string().max(80).optional(),
  instructions: z.string().max(200).regex(/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.md$/).optional(),
});

const InputSchema = z.looseObject({ type: z.literal("object") });

export const TabToolDeclaration = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  views: z.array(z.string().min(1).max(100)).min(1).max(50),
  description: z.string().min(1).max(500).transform(value => botName(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " "))).refine(Boolean),
  effect: z.enum(["read", "ui", "write"]),
  workers: z.boolean().optional(),
  inputSchema: InputSchema,
}).refine(tool => !tool.workers || tool.effect === "read");

export type TabBotDeclaration = z.infer<typeof TabBotDeclaration>;
export type TabToolDeclaration = z.infer<typeof TabToolDeclaration>;

// Reject schemas beyond the converter's supported dialect before they can reach an engine.
export function tabInputValidator(schema: Record<string, unknown>): z.ZodType | null {
  if (Buffer.byteLength(JSON.stringify(schema)) > 8 * 1024) return null;
  const nodes: unknown[] = [schema];
  const container = z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]);
  while (nodes.length) {
    const node = container.safeParse(nodes.pop());
    if (!node.success) continue;
    if (Object.hasOwn(node.data, "pattern") || Object.hasOwn(node.data, "patternProperties")) return null;
    nodes.push(...Object.values(node.data));
  }
  try { return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]); }
  catch { return null; }
}
