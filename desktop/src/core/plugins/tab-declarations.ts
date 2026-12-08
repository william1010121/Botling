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

const NAMED_SCHEMAS = new Set(["properties", "$defs", "definitions"]);

function hasRegexKeyword(schema: unknown): boolean {
  const nodes: { value: unknown; names: boolean }[] = [{ value: schema, names: false }];
  while (nodes.length) {
    const { value, names } = nodes.pop()!;
    if (value === null || typeof value !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      if (!names && (key === "pattern" || key === "patternProperties")) return true;
      nodes.push({ value: child, names: !names && NAMED_SCHEMAS.has(key) });
    }
  }
  return false;
}

// Inspect the same JSON that reaches the converter, including own keys such as __proto__.
export function tabInputValidator(schema: Record<string, unknown>): z.ZodType | null {
  try {
    const json = JSON.stringify(schema);
    if (Buffer.byteLength(json) > 8 * 1024) return null;
    const normalized: Parameters<typeof z.fromJSONSchema>[0] = JSON.parse(json);
    if (hasRegexKeyword(normalized)) return null;
    return z.fromJSONSchema(normalized);
  }
  catch { return null; }
}
