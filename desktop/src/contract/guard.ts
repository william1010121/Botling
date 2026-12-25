import { z } from "zod";

/** A Zod schema as a type guard: true when `value` is what the schema accepts. The value itself is used, not a parsed copy. */
export const guard = <T>(schema: z.ZodType<T>) => (value: unknown): value is T => schema.safeParse(value).success;

/**
 * A string of at most `max` UTF-16 units, what `value.length` counts. Zod's own `.max()` counts code points, so it lets
 * through up to twice that of emoji.
 */
export const stringUpTo = (max: number) => z.string().refine((value) => value.length <= max);
