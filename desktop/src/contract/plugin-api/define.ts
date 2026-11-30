// What every area file of the plugin host API's method table shares (see ../plugin-api-table.ts): the shape of a row and the helper that declares one.
import { z } from "zod";

export const str = (max: number) => z.string().max(max);

/** What a method needs before the core touches the world: a permission in the plugin's package.json, and optionally a plugin shipped with Botling. */
export interface ApiAccess {
  /** The `ccb.permissions` entry the plugin must list (a plugin without it is refused). */
  readonly permission: string;
  /** Said first in the refusal: "<what> needs the "<permission>" permission in package.json." */
  readonly what: string;
  /** Present: only a plugin shipped with Botling may ask, and this is the refusal's words. */
  readonly shipped?: string;
}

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
