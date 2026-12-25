import type { z } from "zod";

/** A Zod schema as a type guard: true when `value` is what the schema accepts. The value itself is used, not a parsed copy. */
export const guard = <T>(schema: z.ZodType<T>) => (value: unknown): value is T => schema.safeParse(value).success;
