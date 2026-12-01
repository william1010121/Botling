// What every area file of the plugin host API's method table shares (see ../plugin-api-table.ts): the shape of a row and the helper that declares one.
import { z } from "zod";

export const str = (max: number) => z.string().max(max);

/** Access to owned data is checked after the permission and shipped gates. */
export type ApiAccess = {
  /** Present when only a plugin shipped with Botling may ask. The value is the refusal text. */
  readonly shipped?: string;
} & (
  | { readonly permission?: never; readonly owns?: never; readonly what?: never }
  | { readonly permission: string; readonly owns?: "note"; readonly what: string }
  | { readonly permission?: never; readonly owns: "note"; readonly what: string }
);

export interface ApiMethod<P extends z.ZodType = z.ZodType, R extends z.ZodType = z.ZodType> {
  readonly params: P;
  readonly result: R;
  readonly access: ApiAccess;
}

/** Keeps each row's own schema types (a plain annotation would widen them). */
export function method<P extends z.ZodType, R extends z.ZodType>(row: ApiMethod<P, R>): ApiMethod<P, R> {
  return row;
}

/** One area's rows: every key is `<area>.<member>` (checked by plugin-api-table.test.ts). */
export type ApiArea = Readonly<Record<string, ApiMethod>>;
